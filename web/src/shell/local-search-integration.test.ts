import { QueryClient, hashKey } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUserCacheStore } from '../cache/idb-store';
import { createFakeIndexedDB } from '../cache/test-idb';
import type { UserCacheStore } from '../cache/types';
import {
  clearLocalSearchSessionCache,
  searchLocalCache,
  mergeSearchGroups,
  type LocalSearchCache,
  type PillarMergeInput,
  type SearchMergeAnchor,
} from './local-search';
import type { SearchNavigationDescriptor } from './search-adapter';
import { getPillarSearchAdapter, pillarResultGroupOrder } from './search-adapters';
import { createSearchController } from './search-controller';
import {
  SEARCH_PILLAR_LABELS,
  isTaskRefQuery,
  orderPillarGroups,
  shouldPromoteTasksGroup,
  shouldQueryPillar,
  type SearchEntry,
  type SearchPillar,
} from './search-entries';

const ALL_PILLARS: readonly SearchPillar[] = [
  'mail',
  'calendar',
  'contacts',
  'tasks',
  'drive',
  'notes',
];
const USER_ID = 'usr_integration_1';

function createSearchCacheFromStore(store: UserCacheStore): LocalSearchCache {
  const sessionToken = Symbol(`integration-search-cache:${store.userID}`);
  return {
    async getRevision() {
      if (store.isDisabled()) return null;
      await store.open().catch(() => undefined);
      if (store.isDisabled()) return null;
      const stats = store.getStats();
      return {
        sessionToken,
        generation: stats.generation,
        syncSeq: stats.syncSeq,
        entryCount: stats.entryCount,
        totalBytes: stats.totalBytes,
      };
    },
    async listRecords(app, entityType) {
      if (store.isDisabled()) return [];
      return store.listRecords(app, entityType);
    },
    async listSnapshots(app) {
      if (store.isDisabled()) return [];
      return store.listSnapshots(app);
    },
  };
}

function createUnifiedSearchPipeline(
  opts: {
    activePillar?: SearchPillar;
    storeDisabled?: boolean;
  } = {},
) {
  const { factory } = createFakeIndexedDB();
  const store = createUserCacheStore({
    userID: USER_ID,
    indexedDB: factory,
    disabled: opts.storeDisabled ?? false,
  });
  const cache = createSearchCacheFromStore(store);
  const queryClient = new QueryClient();
  const navigations: SearchNavigationDescriptor[] = [];
  let pendingTimer: { fn: () => void; cancelled: boolean } | null = null;
  let anchor: SearchMergeAnchor | null = null;
  let highlightedIndex: number | null = null;
  let userMovedHighlight = false;

  const controller = createSearchController(
    {
      activePillar: opts.activePillar ?? 'drive',
      locationSearch: {},
      capabilitiesLoaded: true,
      searchablePillars: ALL_PILLARS,
      isPhoneViewport: () => false,
    },
    {
      navigate: (desc) => navigations.push(desc),
      recordRecent: vi.fn(),
      focusInput: vi.fn(),
      blurInput: vi.fn(),
      focusFirstResult: () => false,
      getAdapter: getPillarSearchAdapter,
      scheduleDebounce: (fn) => {
        const timer = { fn, cancelled: false };
        pendingTimer = timer;
        return () => {
          timer.cancelled = true;
          if (pendingTimer === timer) pendingTimer = null;
        };
      },
    },
  );

  async function computeDropdown(
    serverHitsByPillar: Partial<Record<SearchPillar, unknown[]>> = {},
  ) {
    const snap = controller.getSnapshot();
    const { parsed, seeAllPillar, searching, ready, open } = snap;
    const activePillars = searching
      ? ALL_PILLARS.filter((p) => shouldQueryPillar(parsed, p, ALL_PILLARS))
      : [];

    const localResults =
      searching && activePillars.length > 0
        ? await searchLocalCache({
            userID: USER_ID,
            query: parsed.q,
            pillars: activePillars,
            limit: 5,
            scopedPillar: parsed.effectiveScope,
            timezone: 'UTC',
            queryClient,
            cache,
            now: () => new Date('2026-12-24T12:00:00Z'),
          })
        : null;

    const rawInputs: PillarMergeInput[] = pillarResultGroupOrder.map((pillar) => {
      const adapter = getPillarSearchAdapter(pillar);
      const rawLocal = localResults ? localResults[pillar] : [];
      const rawServer = ready ? (serverHitsByPillar[pillar] ?? []) : [];

      let excludedIds: Set<string> | undefined;
      if (adapter.dedupeWithPillars?.length) {
        excludedIds = new Set<string>();
        for (const other of adapter.dedupeWithPillars) {
          const otherAdapter = getPillarSearchAdapter(other);
          for (const h of localResults ? localResults[other] : []) {
            const id = otherAdapter.getHitId?.(h);
            if (id) excludedIds.add(id);
          }
          if (ready) {
            for (const h of serverHitsByPillar[other] ?? []) {
              const id = otherAdapter.getHitId?.(h);
              if (id) excludedIds.add(id);
            }
          }
        }
      }

      const mapCtx = {
        query: parsed.q,
        limit: 5,
        excludedIds,
        supplemental: pillar === 'drive' ? localResults?.noteFolders : undefined,
        externalState: adapter.getExternalState?.(),
        browserTimezone: 'UTC',
        navigate: (d: SearchNavigationDescriptor) => navigations.push(d),
      };
      const localEntries = rawLocal.length > 0 ? adapter.mapHits(rawLocal, mapCtx) : [];
      const serverEntries = rawServer.length > 0 ? adapter.mapHits(rawServer, mapCtx) : [];
      const supportsFull = adapter.supportsFullResults !== false;
      const makeSeeAll = (): SearchEntry => ({
        id: 'all-' + pillar,
        label: `See all in ${SEARCH_PILLAR_LABELS[pillar]}`,
        kind: 'see-all',
        pillar,
        icon: Search,
        run: () => controller.navigateToPillarResults(pillar, parsed.q, { recordRecent: true }),
      });

      return {
        id: 'pillar-' + pillar,
        title: adapter.label,
        pillar,
        seeAllTop: supportsFull && seeAllPillar === pillar ? makeSeeAll() : undefined,
        seeAllBottom:
          supportsFull &&
          seeAllPillar !== pillar &&
          (localEntries.length > 0 || serverEntries.length > 0)
            ? makeSeeAll()
            : undefined,
        localEntries,
        serverEntries,
        hasPinned:
          pillar === 'tasks' &&
          (localEntries.some((e) => e.pinned) || serverEntries.some((e) => e.pinned)),
      };
    });

    const hasPinned = rawInputs.some((g) => g.pillar === 'tasks' && g.hasPinned);
    const primaryPillar = shouldPromoteTasksGroup(parsed, hasPinned)
      ? 'tasks'
      : (seeAllPillar ?? parsed.effectiveScope ?? opts.activePillar ?? 'drive');
    const ordered = orderPillarGroups(rawInputs, primaryPillar);
    const anchorKey = open
      ? JSON.stringify([
          USER_ID,
          parsed.q,
          parsed.effectiveScope ?? '',
          opts.activePillar ?? 'drive',
        ])
      : '';
    const prevFlat = anchor?.key === anchorKey ? anchor.flatEntryIds : [];
    const highlightedId = highlightedIndex !== null ? (prevFlat[highlightedIndex] ?? null) : null;

    const merged = mergeSearchGroups({
      anchorKey,
      prevAnchor: open ? anchor : null,
      prefixGroups: [],
      pillarGroups: ordered,
      suffixGroups: [],
      highlightedEntryId: highlightedId,
      userMovedHighlight,
      allowPinnedTasksPromotion:
        isTaskRefQuery(parsed.q) && !parsed.typedPillar && !parsed.effectiveScope,
      tasksIsPrimary: primaryPillar === 'tasks',
    });

    const prevKey = anchor?.key ?? null;
    anchor = open ? merged.nextAnchor : null;
    const visible = merged.groups.flatMap((g) => g.entries);
    if (prevKey !== (anchor?.key ?? null)) {
      highlightedIndex = visible.length > 0 ? 0 : null;
      userMovedHighlight = false;
    }
    return { groups: merged.groups, visible };
  }

  return {
    store,
    queryClient,
    controller,
    navigations,
    computeDropdown,
    flushServerDebounce: () => {
      const current = pendingTimer;
      if (current && !current.cancelled) {
        pendingTimer = null;
        current.fn();
      }
    },
    arrowDown: (visible: readonly SearchEntry[]) => {
      userMovedHighlight = true;
      if (visible.length === 0) return null;
      highlightedIndex =
        highlightedIndex === null ? 0 : Math.min(visible.length - 1, highlightedIndex + 1);
      return visible[highlightedIndex] ?? null;
    },
    currentHighlight: (visible: readonly SearchEntry[]) =>
      highlightedIndex !== null ? (visible[highlightedIndex] ?? null) : null,
    currentHighlightIndex: () => highlightedIndex,
  };
}

describe('Unified Search local-first keystroke-0 + non-jumping server merge', () => {
  afterEach(() => {
    clearLocalSearchSessionCache();
  });
  it('renders grouped local hits across all 6 Apps on keystroke 0 before debounce, deduplicates, and keeps keyboard selection rock-steady as server hits arrive', async () => {
    const p = createUnifiedSearchPipeline({ activePillar: 'drive' });
    await p.store.open();
    p.queryClient.setQueryData(['notes', USER_ID, 'folders'], {
      items: [{ id: 'fld_notes', name: 'Notes', path: 'Notes' }],
      former_folders: [],
      note_counts: [],
      pinned_count: 0,
    });

    await p.store.putRecords([
      {
        app: 'mail',
        entityType: 'mail_conversation',
        id: 'thr_10',
        tier: 'core_metadata',
        data: {
          id: 'thr_10',
          account_id: 'acc_1',
          latest_message_id: 'msg_10_latest',
          subject: 'Beacon Launch Plan',
          snippet: 'Launch schedule inside',
          from: { name: 'Samira', address: 'samira@example.test' },
          participants: [{ name: 'Samira', address: 'samira@example.test' }],
          has_attachments: false,
          is_flagged: false,
          is_pinned: false,
          is_read: false,
          latest_at: '2026-12-23T10:00:00Z',
          sort_at: '2026-12-23T10:00:00Z',
          message_count: 2,
          unread_count: 1,
        },
      },
      {
        app: 'calendar',
        entityType: 'calendar',
        id: 'cal_1',
        tier: 'core_metadata',
        data: { id: 'cal_1', name: 'Work', order: 0 },
      },
      {
        app: 'calendar',
        entityType: 'event',
        id: 'evt_10:2026-12-26T10:00:00Z',
        tier: 'core_metadata',
        data: {
          id: 'evt_10',
          calendar_id: 'cal_1',
          summary: 'Beacon Review',
          start: '2026-12-26T10:00:00Z',
          end: '2026-12-26T11:00:00Z',
          recurring: false,
          editable_start: true,
          etag: 'e',
        },
      },
      {
        app: 'contacts',
        entityType: 'address_book',
        id: 'ab_1',
        tier: 'core_metadata',
        data: { id: 'ab_1', name: 'Team' },
      },
      {
        app: 'contacts',
        entityType: 'contact',
        id: 'cnt_10',
        tier: 'core_metadata',
        data: {
          id: 'cnt_10',
          address_book_id: 'ab_1',
          display_name: 'Beacon Lead',
          first_name: 'Beacon',
          last_name: 'Lead',
          organization: 'Tumbleweed',
          etag: 'e',
        },
      },
      {
        app: 'tasks',
        entityType: 'column',
        id: 'col_1',
        tier: 'core_metadata',
        data: { id: 'col_1', name: 'In Progress', role: 'inbox' },
      },
      {
        app: 'tasks',
        entityType: 'task',
        id: 'tsk_10',
        tier: 'core_metadata',
        data: {
          id: 'tsk_10',
          task_number: 10,
          ref: 'T-10',
          column_id: 'col_1',
          title: 'Beacon QA',
          description: '',
          priority: 'high',
          has_recurrence: false,
          position: 'a',
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
          version: 1,
          etag: 'e',
        },
      },
      {
        app: 'notes',
        entityType: 'note',
        id: 'itm_note_10',
        tier: 'note_body',
        data: {
          id: 'itm_note_10',
          name: 'Beacon Guide.md',
          title: 'Beacon Guide',
          path: 'Notes/Beacon Guide.md',
          note_folder_id: 'fld_notes',
          content: '# Beacon Guide\nLocal markdown',
        },
      },
      {
        app: 'drive',
        entityType: 'item',
        id: 'itm_drive_10',
        tier: 'core_metadata',
        data: {
          id: 'itm_drive_10',
          kind: 'file',
          name: 'Beacon Spec.pdf',
          path: 'Files/Beacon Spec.pdf',
          mime_type: 'application/pdf',
          hidden: false,
          starred: false,
          size_bytes: 512,
        },
      },
    ]);

    // 1. Cmd/Ctrl+K opens Unified Search; type keystroke 0 ("b") — debounce has NOT flushed yet!
    p.controller.handleFocusRequest({ scope: null, open: true });
    p.controller.handleInputValueChange('beacon', 'input-change');
    expect(p.controller.getSnapshot().searching).toBe(true);
    expect(p.controller.getSnapshot().ready).toBe(false);

    const keystroke0 = await p.computeDropdown();
    // All 6 Apps rendered instantaneously at keystroke 0!
    expect(keystroke0.groups.map((g) => g.pillar)).toEqual([
      'drive',
      'mail',
      'notes',
      'contacts',
      'calendar',
      'tasks',
    ]);

    // 2. User arrows down to highlight "Beacon Guide" in Notes BEFORE server responds.
    const notesIdx = keystroke0.visible.findIndex((e) => e.id === 'note-itm_note_10');
    expect(notesIdx).toBeGreaterThan(2);
    for (let i = 0; i < notesIdx; i += 1) {
      p.arrowDown(keystroke0.visible);
    }
    expect(p.currentHighlight(keystroke0.visible)?.id).toBe('note-itm_note_10');
    expect(p.currentHighlightIndex()).toBe(notesIdx);

    // 3. Server debounce fires and FTS5 / Semantic Search streams in:
    //    - Drive has a higher-ranked server-only full-text hit (`itm_drive_server_only`) AND a duplicate of `itm_note_10`
    //    - Mail returns an older message in thread `thr_10` (`msg_10_older`, same thread_id) + a server-only email
    //    - Notes returns a higher-ranked semantic hit (`itm_note_semantic`) + enriched `itm_note_10`
    p.flushServerDebounce();
    expect(p.controller.getSnapshot().ready).toBe(true);

    const merged = await p.computeDropdown({
      drive: [
        {
          id: 'itm_drive_server_only',
          kind: 'file',
          name: 'Q4 Full-Text Report.pdf',
          path: 'Files/Q4 Full-Text Report.pdf',
          hidden: false,
          in_trash: false,
          starred: false,
          size_bytes: 1000,
          media_category: 'pdf',
          name_highlight: { text: 'Q4 Full-Text Report.pdf', spans: [] },
          path_highlight: { text: 'Files/Q4 Full-Text Report.pdf', spans: [] },
          body_snippet: { text: 'Contains beacon in PDF body', spans: [{ start: 9, end: 15 }] },
        },
        {
          id: 'itm_note_10',
          kind: 'file',
          name: 'Beacon Guide.md',
          path: 'Notes/Beacon Guide.md',
          hidden: false,
          in_trash: false,
          starred: false,
          size_bytes: 100,
          media_category: 'markdown',
          name_highlight: { text: 'Beacon Guide.md', spans: [] },
          path_highlight: { text: 'Notes/Beacon Guide.md', spans: [] },
        },
        {
          id: 'itm_drive_10',
          kind: 'file',
          name: 'Beacon Spec.pdf',
          path: 'Files/Beacon Spec.pdf',
          hidden: false,
          in_trash: false,
          starred: false,
          size_bytes: 512,
          media_category: 'pdf',
          name_highlight: { text: 'Beacon Spec.pdf', spans: [{ start: 0, end: 6 }] },
          path_highlight: { text: 'Files/Beacon Spec.pdf', spans: [] },
          body_snippet: { text: 'FTS5 Drive snippet', spans: [] },
        },
      ],
      mail: [
        {
          id: 'msg_10_older',
          account_id: 'acc_1',
          etag: 'e',
          folder_id: 'fld_inbox',
          folder_name: 'Inbox',
          folder_role: 'inbox',
          from: { name: 'Samira', address: 'samira@example.test' },
          has_attachments: false,
          has_html: false,
          is_answered: false,
          is_draft: false,
          is_flagged: false,
          is_pinned: false,
          is_read: false,
          received_at: '2026-12-22T10:00:00Z',
          size_bytes: 200,
          snippet: 'Body match in earlier message',
          sort_at: '2026-12-22T10:00:00Z',
          subject: 'Beacon Launch Plan',
          subject_highlight: { text: 'Beacon Launch Plan', spans: [{ start: 0, end: 6 }] },
          excerpt: { text: 'FTS5 Mail body match', spans: [] },
          thread_id: 'thr_10',
          to: null,
          uid: 1,
        },
        {
          id: 'msg_server_only',
          account_id: 'acc_1',
          etag: 'e2',
          folder_id: 'fld_archive',
          folder_name: 'Archive',
          folder_role: 'archive',
          from: { name: 'Jordan', address: 'jordan@example.test' },
          has_attachments: false,
          has_html: false,
          is_answered: false,
          is_draft: false,
          is_flagged: false,
          is_pinned: false,
          is_read: true,
          received_at: '2026-12-01T10:00:00Z',
          size_bytes: 200,
          snippet: 'Archived semantic match',
          sort_at: '2026-12-01T10:00:00Z',
          subject: 'Q3 Retrospective',
          subject_highlight: { text: 'Q3 Retrospective', spans: [] },
          excerpt: { text: 'Semantic match for beacon', spans: [] },
          thread_id: 'thr_99',
          to: null,
          uid: 2,
        },
      ],
      notes: [
        {
          id: 'itm_note_semantic',
          note_folder_id: 'fld_notes',
          path: 'Notes/Architecture.md',
          path_highlight: { text: 'Notes/Architecture.md', spans: [] },
          title: 'Architecture',
          title_highlight: { text: 'Architecture', spans: [] },
          snippet: { text: 'Semantic match for beacon', spans: [] },
        },
        {
          id: 'itm_note_10',
          note_folder_id: 'fld_notes',
          path: 'Notes/Beacon Guide.md',
          path_highlight: { text: 'Notes/Beacon Guide.md', spans: [] },
          title: 'Beacon Guide',
          title_highlight: { text: 'Beacon Guide', spans: [{ start: 0, end: 6 }] },
          snippet: { text: 'FTS5 Notes snippet', spans: [] },
          tags: ['project'],
        },
      ],
    });

    // Active highlight index STILL points to exact same `note-itm_note_10` (ZERO jump)!
    expect(p.currentHighlight(merged.visible)?.id).toBe('note-itm_note_10');
    expect(merged.visible[notesIdx]!.id).toBe('note-itm_note_10');
    expect(merged.visible[notesIdx]!.snippet?.text).toBe('FTS5 Notes snippet');
    expect(merged.visible[notesIdx]!.tags).toEqual(['project']);

    // Deduplication checks:
    // - Notes file `itm_note_10` does NOT appear in Drive.
    expect(merged.visible.filter((e) => e.id === 'drive-itm_note_10')).toHaveLength(0);
    // - Mail thread `thr_10` was enriched in place (no duplicate row for `msg_10_older`).
    expect(merged.visible.filter((e) => e.label === 'Beacon Launch Plan')).toHaveLength(1);
    const mailRow = merged.visible.find((e) => e.label === 'Beacon Launch Plan');
    expect(mailRow?.snippet?.text).toBe('FTS5 Mail body match');

    // Server-only hits (`itm_note_semantic`, `itm_drive_server_only`, `msg_server_only`) all appear cleanly underneath!
    expect(merged.visible.some((e) => e.id === 'note-itm_note_semantic')).toBe(true);
    expect(merged.visible.some((e) => e.id === 'drive-itm_drive_server_only')).toBe(true);
    expect(merged.visible.some((e) => e.id === 'mail-msg_server_only')).toBe(true);

    // 4. Pressing Enter opens the EXACT highlighted Note (`itm_note_10`), NOT a shifted server hit!
    const outcome = p.controller.handleKeyDown({
      key: 'Enter',
      shiftKey: false,
      isComposing: false,
      highlightedEntry: p.currentHighlight(merged.visible),
      operatorEntries: [],
      visibleEntries: merged.visible,
    });
    expect(outcome.preventDefault).toBe(true);
    expect(p.navigations.at(-1)).toEqual({
      to: '/notes/$noteId',
      params: { noteId: 'itm_note_10' },
      search: {},
    });
  });

  it('supports `/` pre-scoping on keystroke 0 without shifting active selection on server merge', async () => {
    const p = createUnifiedSearchPipeline({ activePillar: 'notes' });
    await p.store.open();
    await p.store.putRecords([
      {
        app: 'notes',
        entityType: 'note',
        id: 'itm_1',
        tier: 'note_body',
        data: {
          id: 'itm_1',
          name: 'Roadmap.md',
          title: 'Roadmap',
          path: 'Notes/Roadmap.md',
          note_folder_id: 'fld_1',
          content: 'Q4 roadmap notes',
        },
      },
      {
        app: 'notes',
        entityType: 'note',
        id: 'itm_2',
        tier: 'note_body',
        data: {
          id: 'itm_2',
          name: 'Roadmap Draft.md',
          title: 'Roadmap Draft',
          path: 'Notes/Roadmap Draft.md',
          note_folder_id: 'fld_1',
          content: 'Draft roadmap notes',
        },
      },
    ]);

    // `/` pre-scopes to active Pillar (`notes`).
    p.controller.handleFocusRequest({ scope: 'notes', open: true });
    p.controller.handleInputValueChange('road', 'input-change');

    const step1 = await p.computeDropdown();
    expect(step1.groups.map((g) => g.pillar)).toEqual(['notes']);
    expect(step1.visible.map((e) => e.id)).toEqual(['all-notes', 'note-itm_1', 'note-itm_2']);

    // Arrow down once to `note-itm_1` (index 1).
    p.arrowDown(step1.visible);
    expect(p.currentHighlight(step1.visible)?.id).toBe('note-itm_1');

    // Server ranks `itm_server_top` higher than `itm_1`, plus enriches `itm_1`.
    p.flushServerDebounce();
    const step2 = await p.computeDropdown({
      notes: [
        {
          id: 'itm_server_top',
          note_folder_id: 'fld_1',
          path: 'Notes/Board Deck.md',
          path_highlight: { text: 'Notes/Board Deck.md', spans: [] },
          title: 'Board Deck',
          title_highlight: { text: 'Board Deck', spans: [] },
          snippet: { text: 'Mentions roadmap 12 times', spans: [] },
        },
        {
          id: 'itm_1',
          note_folder_id: 'fld_1',
          path: 'Notes/Roadmap.md',
          path_highlight: { text: 'Notes/Roadmap.md', spans: [] },
          title: 'Roadmap',
          title_highlight: { text: 'Roadmap', spans: [{ start: 0, end: 4 }] },
          snippet: { text: 'Server snippet for Roadmap', spans: [] },
        },
      ],
    });

    // Anchored hits stay at indices 1 and 2; server-only `itm_server_top` appends at index 3.
    expect(step2.visible.map((e) => e.id)).toEqual([
      'all-notes',
      'note-itm_1',
      'note-itm_2',
      'note-itm_server_top',
    ]);
    expect(p.currentHighlight(step2.visible)?.id).toBe('note-itm_1');
  });

  it('merges persisted Notes snapshots alongside partial structured note records without duplicating hits', async () => {
    const p = createUnifiedSearchPipeline({ activePillar: 'drive' });
    await p.store.open();

    // Structured records contain only one note (partial IDB record cache).
    await p.store.putRecords([
      {
        app: 'notes',
        entityType: 'note',
        id: 'itm_note_record',
        tier: 'note_body',
        data: {
          id: 'itm_note_record',
          name: 'Beacon Record.md',
          title: 'Beacon Record',
          path: 'Notes/Beacon Record.md',
          note_folder_id: 'fld_notes',
          modified_at: '2026-12-24T10:00:00Z',
          content: '# Beacon Record\nStructured record body',
        },
      },
    ]);

    // Persisted snapshots hold overlapping records (same ID and same path) plus
    // notes that exist only in list/doc snapshots (cold QueryClient RAM).
    const listKey = ['notes', USER_ID, 'list', { view: 'all', parentID: '' }] as const;
    await p.store.putSnapshot({
      queryHash: hashKey(listKey),
      queryKey: listKey,
      app: 'notes',
      tier: 'core_metadata',
      dataUpdatedAt: Date.now(),
      data: {
        pages: [
          {
            items: [
              {
                id: 'itm_note_record',
                title: 'Beacon Record',
                path: 'Notes/Beacon Record.md',
                note_folder_id: 'fld_notes',
                modified_at: '2026-12-23T10:00:00Z',
                preview_markdown: 'Older snapshot preview',
              },
              {
                id: 'itm_note_stale_path',
                title: 'Beacon Record',
                path: 'Notes/Beacon Record.md',
                note_folder_id: 'fld_notes',
                modified_at: '2026-12-22T10:00:00Z',
                preview_markdown: 'Stale duplicate at same path',
              },
              {
                id: 'itm_note_snap_list',
                title: 'Beacon Guide',
                path: 'Notes/Beacon Guide.md',
                note_folder_id: 'fld_notes',
                modified_at: '2026-12-24T09:00:00Z',
                preview_markdown: 'Snapshot-only guide preview',
              },
            ],
          },
        ],
        pageParams: [undefined],
      },
    });

    const docKey = ['notes', USER_ID, 'note', 'itm_note_snap_doc'] as const;
    await p.store.putSnapshot({
      queryHash: hashKey(docKey),
      queryKey: docKey,
      app: 'notes',
      tier: 'note_body',
      dataUpdatedAt: Date.now(),
      data: {
        id: 'itm_note_snap_doc',
        title: 'Beacon Checklist',
        path: 'Notes/Beacon Checklist.md',
        note_folder_id: 'fld_notes',
        modified_at: '2026-12-24T08:00:00Z',
        content: '# Beacon Checklist\nSnapshot-only note document',
      },
    });

    p.controller.handleFocusRequest({ scope: null, open: true });
    p.controller.handleInputValueChange('beacon', 'input-change');
    expect(p.controller.getSnapshot().ready).toBe(false);

    const dropdown = await p.computeDropdown();
    const notesGroup = dropdown.groups.find((g) => g.pillar === 'notes');
    expect(notesGroup).toBeDefined();

    const noteHits = notesGroup!.entries.filter((e) => e.kind === 'result');
    expect(noteHits.map((e) => e.id)).toEqual([
      'note-itm_note_record',
      'note-itm_note_snap_doc',
      'note-itm_note_snap_list',
    ]);
    // Structured record keeps its richer body snippet rather than being overwritten or duplicated.
    expect(noteHits[0]!.snippet?.text).toContain('Structured record body');
  });

  it('excludes Drive Markdown snapshots, prefers newer snapshots on rename/path reuse, enriches preview records with full doc bodies, and deduplicates in-memory paths', async () => {
    const p = createUnifiedSearchPipeline({ activePillar: 'drive' });
    await p.store.open();

    // Seed: (1) stale record for note A at Notes/Beacon.md, (2) preview-only record with tag for note C,
    // (3) Drive record for standalone Files/Beacon Readme.md.
    await p.store.putRecords([
      {
        app: 'notes',
        entityType: 'note',
        id: 'itm_note_a',
        tier: 'note_body',
        data: {
          id: 'itm_note_a',
          name: 'Beacon.md',
          title: 'Beacon',
          path: 'Notes/Beacon.md',
          note_folder_id: 'fld_notes',
          modified_at: '2026-12-20T10:00:00Z',
          content: '# Old Beacon body',
        },
      },
      {
        app: 'notes',
        entityType: 'note',
        id: 'itm_note_c',
        tier: 'core_metadata',
        data: {
          id: 'itm_note_c',
          name: 'Field Log.md',
          title: 'Field Log',
          path: 'Notes/Field Log.md',
          note_folder_id: 'fld_notes',
          modified_at: '2026-12-24T10:00:00Z',
          preview_markdown: 'Short preview',
          tags: ['ops'],
        },
      },
      {
        app: 'drive',
        entityType: 'item',
        id: 'itm_drive_md',
        tier: 'core_metadata',
        data: {
          id: 'itm_drive_md',
          name: 'Beacon Readme.md',
          path: 'Files/Beacon Readme.md',
          kind: 'file',
          mime_type: 'text/markdown',
          modified_at: '2026-12-24T10:00:00Z',
        },
      },
    ]);

    // Newer list snapshot: note A renamed to Notes/Renamed.md, new note B now owns Notes/Beacon.md,
    // plus stale snapshot note D at Notes/MemorySwap.md.
    const listKey = ['notes', USER_ID, 'list', { view: 'all', parentID: '' }] as const;
    await p.store.putSnapshot({
      queryHash: hashKey(listKey),
      queryKey: listKey,
      app: 'notes',
      tier: 'core_metadata',
      dataUpdatedAt: Date.now(),
      data: {
        pages: [
          {
            items: [
              {
                id: 'itm_note_a',
                title: 'Renamed',
                path: 'Notes/Renamed.md',
                note_folder_id: 'fld_notes',
                modified_at: '2026-12-25T10:00:00Z',
                preview_markdown: 'Moved note A',
              },
              {
                id: 'itm_note_b',
                title: 'Beacon',
                path: 'Notes/Beacon.md',
                note_folder_id: 'fld_notes',
                modified_at: '2026-12-25T11:00:00Z',
                preview_markdown: 'Replacement note B',
              },
              {
                id: 'itm_note_stale_mem',
                title: 'MemorySwap',
                path: 'Notes/MemorySwap.md',
                note_folder_id: 'fld_notes',
                modified_at: '2026-12-21T10:00:00Z',
                preview_markdown: 'Stale snapshot entry',
              },
            ],
          },
        ],
        pageParams: [undefined],
      },
    });

    // Full doc snapshot for note C (same modified_at as preview record, has full body "zebrafish").
    const noteCKey = ['notes', USER_ID, 'note', 'itm_note_c'] as const;
    await p.store.putSnapshot({
      queryHash: hashKey(noteCKey),
      queryKey: noteCKey,
      app: 'notes',
      tier: 'note_body',
      dataUpdatedAt: Date.now(),
      data: {
        id: 'itm_note_c',
        title: 'Field Log',
        path: 'Notes/Field Log.md',
        note_folder_id: 'fld_notes',
        modified_at: '2026-12-24T10:00:00Z',
        content: '# Field Log\nFull body mentions zebrafish',
        in_note_folder: true,
      },
    });

    // Drive Markdown file cached in Notes editor with in_note_folder: false must stay in Drive only.
    const driveMdKey = ['notes', USER_ID, 'note', 'itm_drive_md'] as const;
    await p.store.putSnapshot({
      queryHash: hashKey(driveMdKey),
      queryKey: driveMdKey,
      app: 'notes',
      tier: 'note_body',
      dataUpdatedAt: Date.now(),
      data: {
        id: 'itm_drive_md',
        title: 'Beacon Readme',
        path: 'Files/Beacon Readme.md',
        note_folder_id: '',
        modified_at: '2026-12-24T10:00:00Z',
        content: '# Beacon Readme',
        in_note_folder: false,
      },
    });

    // In-memory QueryClient has newer note ID at Notes/MemorySwap.md.
    p.queryClient.setQueryData(['notes', USER_ID, 'note', 'itm_note_fresh_mem'], {
      id: 'itm_note_fresh_mem',
      title: 'MemorySwap',
      path: 'Notes/MemorySwap.md',
      note_folder_id: 'fld_notes',
      modified_at: '2026-12-25T12:00:00Z',
      content: '# MemorySwap\nFresh in-memory copy',
      in_note_folder: true,
    });

    // 1. "beacon": Note B (reused path) appears in Notes, Drive Readme stays in Drive (not Notes), stale A excluded.
    p.controller.handleFocusRequest({ scope: null, open: true });
    p.controller.handleInputValueChange('beacon', 'input-change');
    const beaconDropdown = await p.computeDropdown();
    const beaconNotes =
      beaconDropdown.groups
        .find((g) => g.pillar === 'notes')
        ?.entries.filter((e) => e.kind === 'result') ?? [];
    const beaconDrive =
      beaconDropdown.groups
        .find((g) => g.pillar === 'drive')
        ?.entries.filter((e) => e.kind === 'result') ?? [];
    expect(beaconNotes.map((e) => e.id)).toEqual(['note-itm_note_b']);
    expect(beaconDrive.map((e) => e.id)).toEqual(['drive-itm_drive_md']);

    // 2. "renamed": renamed note A is found by its newer snapshot title.
    p.controller.handleInputValueChange('renamed', 'input-change');
    const renamedDropdown = await p.computeDropdown();
    const renamedNotes =
      renamedDropdown.groups
        .find((g) => g.pillar === 'notes')
        ?.entries.filter((e) => e.kind === 'result') ?? [];
    expect(renamedNotes.map((e) => e.id)).toEqual(['note-itm_note_a']);

    // 3. "memoryswap": in-memory note deduplicates stale snapshot sharing Notes/MemorySwap.md.
    p.controller.handleInputValueChange('memoryswap', 'input-change');
    const memDropdown = await p.computeDropdown();
    const memNotes =
      memDropdown.groups
        .find((g) => g.pillar === 'notes')
        ?.entries.filter((e) => e.kind === 'result') ?? [];
    expect(memNotes.map((e) => e.id)).toEqual(['note-itm_note_fresh_mem']);

    // 4. "tag:ops zebrafish": preview-only record enriched with full snapshot body while keeping tags.
    p.controller.handleInputValueChange('tag:ops zebrafish', 'input-change');
    const enrichedDropdown = await p.computeDropdown();
    const enrichedNotes =
      enrichedDropdown.groups
        .find((g) => g.pillar === 'notes')
        ?.entries.filter((e) => e.kind === 'result') ?? [];
    expect(enrichedNotes.map((e) => e.id)).toEqual(['note-itm_note_c']);
  });
});
