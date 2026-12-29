import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { SelectionController } from '../components/selection';
import { TooltipProvider } from '../components/ui/icon-button';
import { groupMailListRows, visibleRowsFromSections } from './mail-list-groups';
import type { ListRow } from './mail-list-rows';
import { MailListPane } from './mail-list-pane';
import {
  buildMailVirtualItems,
  estimateMailItemHeight,
  estimateMailSearchHitHeight,
} from './mail-virtual-items';
import { MailSearchResults, type MailSearchState } from './search';
import type { MailSearchHit } from './search-query';
import type { MailReadingController } from './use-mail-reading';
import type { MailTriageController } from './use-mail-triage';
import type { MailViewData } from './use-mail-view-data';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <a href="/settings/mail" className={className}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
}));

vi.mock('../components/ui/context-menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/ui/context-menu')>();
  return {
    ...actual,
    ContextMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    ContextMenuActionList: () => null,
  };
});

vi.mock('../components/ui/popover', () => ({
  Popover: ({ trigger }: { trigger: ReactNode }) => <div>{trigger}</div>,
}));

vi.mock('../shell/pillar-frame', () => ({
  PillarBar: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  PillarBarLead: () => null,
}));

vi.mock('./reading-layout', () => ({
  MailDensityMenu: () => null,
  MailLayoutPicker: () => null,
}));

vi.mock('./sender-avatar', () => ({
  MailSenderAvatar: () => <span className="mail-row-avatar" />,
  resolveSenderPhoto: () => undefined,
  useMailSenderPhotos: () => new Map(),
}));

vi.mock('./vips-api', () => ({
  isAddressVIP: () => false,
  isRowVIPSender: () => false,
  resolveVIPTargetAddresses: () => [],
  useToggleMailVIP: () => ({ mutate: vi.fn(), isPending: false }),
}));

function makeListRow(index: number, overrides: Partial<ListRow> = {}): ListRow {
  const id = `msg_${index}`;
  const receivedAt = overrides.receivedAt ?? '2026-12-24T12:00:00Z';
  return {
    id,
    messageID: id,
    accountID: 'acc_1',
    senders: `Sender ${index}`,
    senderAddresses: `sender${index}@example.test`,
    senderEmails: [`sender${index}@example.test`],
    primarySender: { name: `Sender ${index}`, address: `sender${index}@example.test` },
    subject: `Subject line ${index}`,
    snippet: `Preview snippet for message ${index}`,
    receivedAt,
    sortAt: overrides.sortAt ?? receivedAt,
    isRead: index % 2 === 0,
    isFlagged: false,
    isPinned: false,
    hasAttachments: false,
    count: 1,
    hasDraft: false,
    ...overrides,
  };
}

function makeSelectionController(): SelectionController<ListRow> {
  return {
    selectedIds: new Set(),
    selectedItems: [],
    selectedMeta: new Map(),
    count: 0,
    anchor: undefined,
    touchMode: false,
    bulkActive: false,
    hasSelection: false,
    isSelected: () => false,
    select: vi.fn(),
    setSingle: vi.fn(),
    deselect: vi.fn(),
    selectAll: vi.fn(),
    clear: vi.fn(),
    enterTouchMode: vi.fn(),
    exitTouchMode: vi.fn(),
    getItemProps: () => ({
      'data-selection-item': '',
      onMouseDown: vi.fn(),
      onClickCapture: vi.fn(),
      onDoubleClick: vi.fn(),
    }),
  };
}

function countElements(html: string): number {
  return (html.match(/<[a-zA-Z][^/>]*>/g) ?? []).length;
}

describe('mail list virtualization model & DOM ceiling', () => {
  it('flattens grouped Pinned + date sections with sticky indices, collapsed sections, and O(1) row lookup', () => {
    const now = new Date('2026-12-24T18:00:00Z');
    const rows = [
      makeListRow(0, { isPinned: true, receivedAt: '2026-12-20T10:00:00Z' }),
      makeListRow(1, { receivedAt: '2026-12-24T15:00:00Z' }),
      makeListRow(2, { receivedAt: '2026-12-24T11:00:00Z' }),
      makeListRow(3, { receivedAt: '2026-12-23T14:00:00Z' }),
    ];
    const sections = groupMailListRows(rows, {
      pinnedFirst: true,
      zone: 'UTC',
      weekStart: 'sunday',
      now,
    });
    const collapsed = new Set(['today']);
    const visible = visibleRowsFromSections(sections, collapsed);

    const model = buildMailVirtualItems({
      grouped: true,
      sections,
      collapsedSectionKeys: collapsed,
      visibleRows: visible,
    });

    expect(model.stickyIndices).toEqual([0, 2, 3]);
    expect(model.items.map((item) => item.key)).toEqual([
      'header:pinned',
      'msg_0',
      'header:today',
      'header:yesterday',
      'msg_3',
    ]);
    // First date header after Pinned is flagged for its top divider.
    const todayHeader = model.items[2];
    expect(todayHeader?.kind === 'header' && todayHeader.afterPinned).toBe(true);
    expect(todayHeader?.kind === 'header' && todayHeader.collapsed).toBe(true);
    // Visible row indices stay contiguous (0, 1) for aria-posinset.
    expect(model.indexByRowID.get('msg_0')).toBe(1);
    expect(model.indexByRowID.get('msg_3')).toBe(4);
    expect(model.indexByRowID.has('msg_1')).toBe(false);
    expect(model.items[4]?.kind === 'row' && model.items[4].rowIndex).toBe(1);
  });

  it('distinguishes height estimates across headers, density modes, and phone viewports', () => {
    const rowItem = buildMailVirtualItems({
      grouped: false,
      sections: [],
      collapsedSectionKeys: new Set(),
      visibleRows: [makeListRow(0)],
    }).items[0];
    expect(estimateMailItemHeight(rowItem, 'comfortable', false)).toBeGreaterThan(
      estimateMailItemHeight(rowItem, 'compact', false),
    );
    expect(
      estimateMailSearchHitHeight({
        hasSnippet: true,
        hasFolder: true,
        density: 'comfortable',
        phone: false,
      }),
    ).toBeGreaterThan(
      estimateMailSearchHitHeight({
        hasSnippet: false,
        hasFolder: false,
        density: 'compact',
        phone: false,
      }),
    );
  });

  it('virtualizes 500 grouped mail rows under 1,500 DOM elements with aria-rowcount and aria-posinset', () => {
    const now = new Date('2026-12-24T18:00:00Z');
    const rows = Array.from({ length: 500 }, (_, i) =>
      makeListRow(i, {
        isPinned: i < 5,
        receivedAt: i < 200 ? '2026-12-24T12:00:00Z' : '2026-12-23T12:00:00Z',
      }),
    );
    const sections = groupMailListRows(rows, {
      pinnedFirst: true,
      zone: 'UTC',
      weekStart: 'sunday',
      now,
    });
    const visible = visibleRowsFromSections(sections, new Set());
    const qc = new QueryClient();

    const view = {
      listInteractive: true,
      listTitle: 'Inbox',
      headingUnread: 250,
      filterOnly: false,
      filtersOnList: false,
      syncPending: false,
      handleSyncAll: vi.fn(),
      accounts: [
        {
          id: 'acc_1',
          name: 'Personal',
          email: 'me@example.test',
          color: '#3b82f6',
          has_smtp: true,
        },
      ],
      accountsByID: new Map(),
      foldersByAccount: new Map(),
      canEmptySelectedFolder: false,
      selectedFolder: undefined,
      search: { active: false, ready: false, query: '', hits: [], total: undefined, results: {} },
      listQuery: {
        isPending: false,
        isError: false,
        data: { pages: [{ items: rows }] },
        hasNextPage: false,
        isFetching: false,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        fetchNextPage: vi.fn(),
      },
      grouped: true,
      sections,
      dateSectionCount: 2,
      allDateSectionsCollapsed: false,
      collapsedSectionKeys: new Set<string>(),
      hasLoadedRows: true,
      visibleRows: visible,
      selectableRowsByID: new Map(visible.map((r) => [r.id, r])),
      grouping: false,
      showAccountTag: false,
      zone: 'UTC',
      selection: { kind: 'unified', id: 'all_inboxes' },
      activeMailView: undefined,
      mailViewFiltersActive: false,
      mailVIPs: [],
      vipEmailSet: new Set<string>(),
    } as unknown as MailViewData;

    const reading = {
      selectedSummary: null,
      selectedMessageIDRef: { current: null },
      readingConversation: false,
      activeMessage: null,
      closeReader: vi.fn(),
      handleToggleRead: vi.fn(),
    } as unknown as MailReadingController;

    const triage = {
      actionScopeRole: 'inbox',
      anyActionPending: false,
      actionError: null,
      dragRowIDs: new Set<string>(),
      allowedActionsForRows: () => new Set(),
      canSnooze: () => true,
      canEditMailViews: () => true,
      runAction: vi.fn(),
      runMailViewOverride: vi.fn(),
      setSnoozeRows: vi.fn(),
      setMoveRows: vi.fn(),
      setViewsPickerRows: vi.fn(),
      startMailDrag: vi.fn(),
      clearMailDrag: vi.fn(),
    } as unknown as MailTriageController;

    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <MailListPane
            userID="usr_1"
            phone={false}
            listPaneRef={{ current: null }}
            readerSolePane={false}
            selecting={false}
            mailboxesButton={null}
            filter=""
            onFilterChange={vi.fn()}
            readingLayout={{ layout: 'right_split' } as never}
            rowDensity={{ density: 'comfortable' } as never}
            view={view}
            rowSelection={makeSelectionController()}
            reading={reading}
            triage={triage}
            mailTasks={{ startNewTask: vi.fn(), openExistingPicker: vi.fn(), pickerDialog: null }}
            conversationToggleReadRef={{ current: null }}
            onOpenFolderDialog={vi.fn()}
            onToggleSection={vi.fn()}
            onToggleAllDateSections={vi.fn()}
            onCreateRule={vi.fn()}
            onPrintRow={vi.fn()}
            onOpenManageVIPs={vi.fn()}
            ownAddresses={new Set()}
          />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const renderedRowCount = (html.match(/class="mail-row-item"/g) ?? []).length;
    expect(renderedRowCount).toBeGreaterThan(0);
    expect(renderedRowCount).toBeLessThan(30);
    expect(html).toContain('data-row-count="500"');
    expect(html).toContain('aria-posinset="1"');
    expect(html).toContain('aria-setsize="500"');
    expect(html).toContain('data-testid="mail-group-toggle-pinned"');
    expect(html).toContain('data-sticky="true"');
    expect(countElements(html)).toBeLessThan(1500);
  });

  it('virtualizes 500 Mail search hits under 1,500 DOM elements with aria-rowcount and aria-posinset', () => {
    const hits: MailSearchHit[] = Array.from({ length: 500 }, (_, i) => ({
      id: `hit_${i}`,
      account_id: 'acc_1',
      folder_id: 'fld_inbox',
      folder_name: 'Inbox',
      folder_role: 'inbox',
      etag: `etag_${i}`,
      from: { name: `Sender ${i}`, address: `sender${i}@example.test` },
      subject: `Invoice ${i}`,
      subject_highlight: { text: `Invoice ${i}`, spans: [{ start: 0, end: 7 }] },
      snippet: `Matching body ${i}`,
      received_at: '2026-12-24T12:00:00Z',
      sort_at: '2026-12-24T12:00:00Z',
      is_read: true,
      is_flagged: false,
      is_pinned: false,
      is_answered: false,
      is_draft: false,
      has_attachments: false,
      has_html: false,
      size_bytes: 512,
      thread_id: `thr_${i}`,
      to: [{ address: 'me@example.test' }],
      uid: i + 1,
    }));

    const search = {
      active: true,
      ready: true,
      query: 'Invoice',
      hits,
      total: 500,
      results: {
        isPending: false,
        isError: false,
        data: { pages: [{ items: hits }] },
        hasNextPage: false,
        isFetching: false,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        fetchNextPage: vi.fn(),
        refetch: vi.fn(),
      },
    } as unknown as MailSearchState;

    const qc = new QueryClient();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <MailSearchResults
          search={search}
          scope="all"
          selectedID={null}
          density="compact"
          onSelect={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const renderedRowCount = (html.match(/class="mail-row-item"/g) ?? []).length;
    expect(renderedRowCount).toBeGreaterThan(0);
    expect(renderedRowCount).toBeLessThan(30);
    expect(html).toContain('data-row-count="500"');
    expect(html).toContain('aria-posinset="1"');
    expect(html).toContain('aria-setsize="500"');
    expect(countElements(html)).toBeLessThan(1500);
  });
});
