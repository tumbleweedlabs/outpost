import { skipToken, useInfiniteQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useVirtualizer, useWindowVirtualizer, type Virtualizer } from '@tanstack/react-virtual';
import { useAppActivityContext } from '../shell/app-activity-context';
import { ListFilter, Paperclip, Pin, Star } from 'lucide-react';
import {
  lazy,
  Suspense,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type LiHTMLAttributes,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import type { MailAccount } from './api';
import type { MailSelection } from './unified-nav';
import { HighlightedTextView } from '../components/ui/highlighted-text';
import { IconButton } from '../components/ui/icon-button';
import { Popover } from '../components/ui/popover';
import { SwipeableRow, type SwipeableRowAction } from '../components/ui/swipeable-row';
import { useDateTimePreferences } from '../lib/date-time';
import {
  buildStickyRangeExtractor,
  DEFAULT_VIRTUAL_INITIAL_RECT,
  safeMeasureElement,
  safeObserveElementRect,
  useActivityVirtualizerMeasure,
  useElementScrollMargin,
  useWindowScrollMargin,
} from '../lib/virtual-list';
import { hasCanonicalOperator, toggleOperatorToken } from '../shell/search-operators';
const LazyMailRemoteSearch = lazy(() =>
  import('./remote-search').then((mod) => ({ default: mod.MailRemoteSearch })),
);
import { MailListEnd } from './list-end';
import { formatShortDate } from './format';
import { estimateMailSearchHitHeight, type MailListHandle } from './mail-virtual-items';
import {
  MailSenderAvatar,
  resolveSenderPhoto,
  type MailDensity,
  type SenderPhoto,
} from './sender-avatar';
import {
  anywhereFilter,
  popoverFilters,
  searchMailRequest,
  splitMailQuery,
  validateMailSearch,
  type MailSearchHit,
} from './search-query';
import './search.css';

export {
  isFilterOnlyQuery,
  joinMailQuery,
  searchMailRequest,
  splitMailQuery,
  validateMailSearch,
  type MailPhoneScreen,
  type MailSearchHit,
} from './search-query';

/**
 * The search operators that keep a filter on the list the User is looking
 * at: '' for All Mail, which every search already covers, and null for
 * Snoozed and Scheduled, which search cannot name.
 */
export function mailListScope(selection: MailSelection, accounts: MailAccount[]): string | null {
  if (selection.kind === 'folder') return `folder:${selection.id}`;
  if (
    selection.kind === 'scheduled' ||
    selection.kind === 'follow_ups' ||
    selection.kind === 'mail_view'
  )
    return null;
  switch (selection.id) {
    case 'all_inboxes': {
      const included = accounts.filter((a) => a.include_in_all_inboxes);
      const narrowed = included.length > 0 && included.length < accounts.length;
      return ['in:inbox', ...(narrowed ? included.map((a) => `account:${a.id}`) : [])].join(' ');
    }
    case 'flagged':
      return 'is:flagged';
    case 'drafts':
      return 'in:drafts';
    case 'sent':
      return 'in:sent';
    case 'all_mail':
      return '';
    default:
      return null;
  }
}

/** Runs the Email search for the query once typing pauses. */
export function useMailSearch(userID: string, query: string) {
  const { timezone } = useDateTimePreferences(userID);
  const q = query.trim();
  const [settled, setSettled] = useState(q);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(q), 180);
    return () => window.clearTimeout(timer);
  }, [q]);
  const ready = q !== '' && q === settled;
  const results = useInfiniteQuery({
    queryKey: ['mail', userID, 'search', settled, timezone],
    initialPageParam: undefined as string | undefined,
    queryFn: ready
      ? ({ pageParam, signal }) =>
          searchMailRequest({ q: settled, timezone, cursor: pageParam }, signal)
      : skipToken,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });
  const hits = useMemo(
    () => (ready ? (results.data?.pages.flatMap((page) => page.items ?? []) ?? []) : []),
    [ready, results.data],
  );
  return {
    active: q !== '',
    ready,
    query: settled,
    hits,
    total: ready ? results.data?.pages[0]?.total_count : undefined,
    results,
  };
}

export type MailSearchState = ReturnType<typeof useMailSearch>;

/**
 * The Filter button: Unread, Starred and Has attachment, plus Include Trash
 * and Spam while a search is running.
 */
export function MailFilterButton({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const searching =
    splitMailQuery(value).text.trim() !== '' ||
    hasCanonicalOperator(value, anywhereFilter.operator, 'mail');
  const options = searching ? [...popoverFilters, anywhereFilter] : popoverFilters;
  const set = options.filter(({ operator }) =>
    hasCanonicalOperator(value, operator, 'mail'),
  ).length;
  return (
    <Popover
      label="Filter"
      testID="mail-filter"
      className="mail-filter-popover"
      align="end"
      trigger={
        <IconButton
          icon={ListFilter}
          label="Filter"
          aria-description={
            set > 0 ? (set === 1 ? '1 filter in use' : `${set} filters in use`) : undefined
          }
          className="mail-filter-trigger"
          data-active={set > 0 || undefined}
        />
      }
    >
      <fieldset className="mail-filter-options">
        <legend className="sr-only">Search filters</legend>
        {options.map(({ operator, label }) => (
          <label key={operator} className="mail-filter-option">
            <input
              type="checkbox"
              name="filter"
              value={operator}
              checked={hasCanonicalOperator(value, operator, 'mail')}
              onChange={() => onChange(toggleOperatorToken(value, operator, 'mail'))}
            />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
    </Popover>
  );
}

function senderLabel(hit: MailSearchHit): string {
  return hit.from?.name?.trim() || hit.from?.address?.trim() || 'Unknown sender';
}

/** The Email search results that replace the message list while a search is active. */
export function MailSearchResults({
  search,
  scope = 'all',
  phone = false,
  selectedID,
  selecting = false,
  density = 'compact',
  showAccountTag = false,
  accountsByID,
  senderPhotos,
  listHandleRef,
  getRowProps,
  getRowSwipe,
  onSelect,
}: {
  search: MailSearchState;
  /**
   * 'list' when filters narrow the list on screen, so rows leave out their
   * folder; 'all mail' when filters had to widen to all mail, which the count
   * says; 'all' for a typed search.
   */
  scope?: 'list' | 'all mail' | 'all';
  phone?: boolean;
  selectedID: string | null;
  selecting?: boolean;
  density?: MailDensity;
  showAccountTag?: boolean;
  accountsByID?: ReadonlyMap<string, MailAccount>;
  senderPhotos?: ReadonlyMap<string, SenderPhoto>;
  listHandleRef?: Ref<MailListHandle>;
  getRowProps?: (hit: MailSearchHit) => LiHTMLAttributes<HTMLLIElement>;
  getRowSwipe?: (hit: MailSearchHit) => {
    leftActions: readonly SwipeableRowAction[];
    rightActions: readonly SwipeableRowAction[];
    enabled: boolean;
    resetKey?: string;
  } | null;
  onSelect: (id: string) => void;
}) {
  const { results, hits, total, ready } = search;
  const dateTimePrefs = useDateTimePreferences();
  const navigate = useNavigate();
  const activity = useAppActivityContext();
  const routeQ = typeof activity?.search.q === 'string' ? activity.search.q : '';
  const quickFilters =
    scope === 'list' && !hasCanonicalOperator(routeQ, anywhereFilter.operator, 'mail')
      ? popoverFilters
      : [...popoverFilters, anywhereFilter];

  const toggleQuickFilter = (operator: string) => {
    const nextQ = toggleOperatorToken(routeQ, operator, 'mail').trim();
    void navigate({
      to: '/mail',
      search: (previous) => ({
        ...validateMailSearch(previous as Record<string, unknown>),
        q: nextQ || undefined,
      }),
      replace: true,
      resetScroll: false,
    });
  };

  const quickChipStrip = (
    <div
      className="mail-search-chips"
      role="group"
      aria-label="Mail search filters"
      data-testid="mail-search-chips"
    >
      {quickFilters.map(({ operator, label }) => {
        const active = hasCanonicalOperator(routeQ, operator, 'mail');
        return (
          <button
            key={operator}
            type="button"
            className="mail-search-chip"
            aria-pressed={active}
            onClick={() => toggleQuickFilter(operator)}
          >
            {label}
          </button>
        );
      })}
    </div>
  );

  if (!ready || results.isPending) {
    return (
      <div className="mail-message-list-scroll" data-testid="mail-search-results">
        {quickChipStrip}
        <div className="mail-list-empty" role="status">
          <p>Searching Mail…</p>
        </div>
      </div>
    );
  }
  // Only with nothing loaded: when a later page fails, the matches stay and
  // the end of the list offers Try again.
  if (results.isError && !results.data) {
    return (
      <div className="mail-message-list-scroll" data-testid="mail-search-results">
        {quickChipStrip}
        <div className="mail-list-empty" role="alert">
          <p>Could not search Mail.</p>
        </div>
      </div>
    );
  }
  const header = (
    <>
      {quickChipStrip}
      {hits.length === 0 ? (
        <div className="mail-list-empty" role="status">
          <p>
            {scope === 'list'
              ? 'No messages here match these filters.'
              : 'No messages match this search.'}
          </p>
        </div>
      ) : (
        <p className="mail-search-count" role="status">
          {total === 1 ? '1 matching message' : `${total ?? hits.length} matching messages`}
          {scope === 'all mail' && ' in all mail'}
        </p>
      )}
    </>
  );

  const footer = (
    <>
      {(hits.length > 0 || results.hasNextPage) && (
        <MailListEnd
          list={results}
          loading="Loading more matches…"
          end={(results.data?.pages.length ?? 0) > 1 ? 'No more matches' : undefined}
        />
      )}
      {/* Always last and always mounted here, so its summary stays put when
          the search finds messages and the empty state becomes a list. Keyed
          by the query, so a new search starts with a fresh button. */}
      <Suspense fallback={null}>
        <LazyMailRemoteSearch
          key={search.query}
          query={search.query}
          onFound={() => void results.refetch()}
        />
      </Suspense>
    </>
  );

  return (
    <MailVirtualSearchList
      key={phone ? 'window' : 'element'}
      phone={phone}
      hits={hits}
      scope={scope}
      selectedID={selectedID}
      selecting={selecting}
      density={density}
      showAccountTag={showAccountTag}
      accountsByID={accountsByID}
      senderPhotos={senderPhotos}
      dateTimePrefs={dateTimePrefs}
      listHandleRef={listHandleRef}
      getRowProps={getRowProps}
      getRowSwipe={getRowSwipe}
      onSelect={onSelect}
      header={header}
      footer={footer}
    />
  );
}

interface MailVirtualSearchListProps {
  phone: boolean;
  hits: readonly MailSearchHit[];
  scope: 'list' | 'all mail' | 'all';
  selectedID: string | null;
  selecting: boolean;
  density: MailDensity;
  showAccountTag: boolean;
  accountsByID?: ReadonlyMap<string, MailAccount>;
  senderPhotos?: ReadonlyMap<string, SenderPhoto>;
  dateTimePrefs: ReturnType<typeof useDateTimePreferences>;
  listHandleRef?: Ref<MailListHandle>;
  getRowProps?: (hit: MailSearchHit) => LiHTMLAttributes<HTMLLIElement>;
  getRowSwipe?: (hit: MailSearchHit) => {
    leftActions: readonly SwipeableRowAction[];
    rightActions: readonly SwipeableRowAction[];
    enabled: boolean;
    resetKey?: string;
  } | null;
  onSelect: (id: string) => void;
  header: ReactNode;
  footer: ReactNode;
}

function MailVirtualSearchList(props: MailVirtualSearchListProps) {
  if (props.phone) {
    return <MailVirtualSearchListWindow {...props} />;
  }
  return <MailVirtualSearchListElement {...props} />;
}

function MailVirtualSearchListElement(props: MailVirtualSearchListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [focusedRowID, setFocusedRowID] = useState<string | null>(null);
  const pendingFocusIDRef = useRef<string | null>(null);
  const { hits, scope, density } = props;
  const scrollMargin = useElementScrollMargin(scrollRef, listRef, hits.length > 0);

  const indexByRowID = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < hits.length; i += 1) map.set(hits[i]!.id, i);
    return map;
  }, [hits]);

  const focusedIdx = focusedRowID ? indexByRowID.get(focusedRowID) : undefined;
  const pinnedIndices = useMemo(
    () => (focusedIdx !== undefined ? [focusedIdx] : undefined),
    [focusedIdx],
  );
  const rangeExtractor = useMemo(
    () => buildStickyRangeExtractor({ stickyIndices: [], pinnedIndices, count: hits.length }),
    [pinnedIndices, hits.length],
  );

  const virtualizer = useVirtualizer({
    count: hits.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const hit = hits[index];
      return estimateMailSearchHitHeight({
        hasSnippet: Boolean(hit?.excerpt || hit?.snippet),
        hasFolder: Boolean(hit?.folder_name && scope !== 'list'),
        density,
        phone: false,
      });
    },
    getItemKey: (index) => hits[index]?.id ?? index,
    measureElement: safeMeasureElement,
    observeElementRect: safeObserveElementRect,
    initialRect: DEFAULT_VIRTUAL_INITIAL_RECT,
    scrollMargin,
    overscan: 6,
    rangeExtractor,
    useFlushSync: false,
  });

  useActivityVirtualizerMeasure(virtualizer, `search:${density}:${scope}`);

  return (
    <MailVirtualSearchListBody
      {...props}
      scrollRef={scrollRef}
      listRef={listRef}
      virtualizer={virtualizer}
      scrollMargin={scrollMargin}
      indexByRowID={indexByRowID}
      setFocusedRowID={setFocusedRowID}
      pendingFocusIDRef={pendingFocusIDRef}
    />
  );
}

function MailVirtualSearchListWindow(props: MailVirtualSearchListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [focusedRowID, setFocusedRowID] = useState<string | null>(null);
  const pendingFocusIDRef = useRef<string | null>(null);
  const { hits, scope, density } = props;

  const scrollMargin = useWindowScrollMargin(listRef, true);
  const indexByRowID = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < hits.length; i += 1) map.set(hits[i]!.id, i);
    return map;
  }, [hits]);

  const focusedIdx = focusedRowID ? indexByRowID.get(focusedRowID) : undefined;
  const pinnedIndices = useMemo(
    () => (focusedIdx !== undefined ? [focusedIdx] : undefined),
    [focusedIdx],
  );
  const rangeExtractor = useMemo(
    () => buildStickyRangeExtractor({ stickyIndices: [], pinnedIndices, count: hits.length }),
    [pinnedIndices, hits.length],
  );

  const virtualizer = useWindowVirtualizer({
    count: hits.length,
    estimateSize: (index) => {
      const hit = hits[index];
      return estimateMailSearchHitHeight({
        hasSnippet: Boolean(hit?.excerpt || hit?.snippet),
        hasFolder: Boolean(hit?.folder_name && scope !== 'list'),
        density,
        phone: true,
      });
    },
    getItemKey: (index) => hits[index]?.id ?? index,
    measureElement: safeMeasureElement,
    overscan: 6,
    scrollMargin,
    rangeExtractor,
    useFlushSync: false,
  });

  useActivityVirtualizerMeasure(virtualizer, `search-phone:${density}:${scope}`);

  return (
    <MailVirtualSearchListBody
      {...props}
      scrollRef={scrollRef}
      listRef={listRef}
      virtualizer={virtualizer}
      scrollMargin={scrollMargin}
      indexByRowID={indexByRowID}
      setFocusedRowID={setFocusedRowID}
      pendingFocusIDRef={pendingFocusIDRef}
    />
  );
}

function MailVirtualSearchListBody<TScrollElement extends Element | Window>({
  hits,
  scope,
  selectedID,
  selecting,
  density,
  showAccountTag,
  accountsByID,
  senderPhotos,
  dateTimePrefs,
  listHandleRef,
  getRowProps,
  getRowSwipe,
  onSelect,
  header,
  footer,
  scrollRef,
  listRef,
  virtualizer,
  scrollMargin,
  indexByRowID,
  setFocusedRowID,
  pendingFocusIDRef,
}: MailVirtualSearchListProps & {
  scrollRef: RefObject<HTMLDivElement | null>;
  listRef: RefObject<HTMLUListElement | null>;
  virtualizer: Virtualizer<TScrollElement, Element>;
  scrollMargin: number;
  indexByRowID: Map<string, number>;
  setFocusedRowID: (id: string | null) => void;
  pendingFocusIDRef: RefObject<string | null>;
}) {
  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();

  useImperativeHandle(
    listHandleRef,
    () => ({
      scrollToRow: (id, options) => {
        const index = indexByRowID.get(id);
        if (index === undefined) return;
        virtualizer.scrollToIndex(index, { align: options?.align ?? 'auto' });
        if (options?.focus) {
          pendingFocusIDRef.current = id;
          setFocusedRowID(id);
          const existing = listRef.current?.querySelector<HTMLElement>(
            `li.mail-row-item[data-row-id="${CSS.escape(id)}"] .mail-message-row`,
          );
          if (existing) {
            pendingFocusIDRef.current = null;
            existing.focus({ preventScroll: true });
          }
        }
      },
    }),
    [indexByRowID, listRef, pendingFocusIDRef, setFocusedRowID, virtualizer],
  );

  useLayoutEffect(() => {
    const targetID = pendingFocusIDRef.current;
    if (!targetID) return;
    const button = listRef.current?.querySelector<HTMLElement>(
      `li.mail-row-item[data-row-id="${CSS.escape(targetID)}"] .mail-message-row`,
    );
    if (!button) return;
    pendingFocusIDRef.current = null;
    button.focus({ preventScroll: true });
  });

  return (
    <div ref={scrollRef} className="mail-message-list-scroll" data-testid="mail-search-results">
      {header}
      {hits.length > 0 && (
        <ul
          ref={listRef}
          className="mail-message-list"
          data-row-count={hits.length}
          data-density={density}
          data-selecting={selecting ? '' : undefined}
          data-virtualized="true"
          style={{ height: `${totalSize}px`, position: 'relative' }}
        >
          {virtualItems.map((vItem) => {
            const hit = hits[vItem.index];
            if (!hit) return null;
            const isDraft = hit.id.startsWith('drf_');
            const msgAccount = accountsByID?.get(hit.account_id);
            const senderPhoto =
              density === 'comfortable'
                ? resolveSenderPhoto(senderPhotos, hit.from?.address, hit.id)
                : undefined;
            const meta = (
              <span className="mail-row-meta">
                {hit.is_pinned && (
                  <Pin size={13} strokeWidth={1.75} className="mail-pin-icon" aria-label="Pinned" />
                )}
                {hit.is_flagged && (
                  <Star
                    size={13}
                    strokeWidth={1.75}
                    className="mail-flag-icon"
                    aria-label="Starred"
                  />
                )}
                {hit.has_attachments && (
                  <Paperclip size={13} strokeWidth={1.75} aria-label="Has attachment" />
                )}
                <time dateTime={hit.received_at}>
                  {formatShortDate(hit.received_at, dateTimePrefs)}
                </time>
              </span>
            );
            const subject = (
              <span className="mail-row-subject">
                {hit.subject_highlight.text ? (
                  <bdi>
                    <HighlightedTextView value={hit.subject_highlight} />
                  </bdi>
                ) : (
                  '(No subject)'
                )}
              </span>
            );
            const snippet = hit.excerpt ? (
              <span className="mail-row-snippet">
                <bdi>
                  <HighlightedTextView value={hit.excerpt} />
                </bdi>
              </span>
            ) : hit.snippet ? (
              <span className="mail-row-snippet">{hit.snippet}</span>
            ) : null;
            const folder =
              hit.folder_name && scope !== 'list' ? (
                <span className="mail-search-folder">
                  <bdi>{hit.folder_name}</bdi>
                </span>
              ) : null;
            const offsetY = vItem.start - scrollMargin;
            const extraRowProps = !isDraft ? getRowProps?.(hit) : undefined;
            const swipeProps = !isDraft ? getRowSwipe?.(hit) : null;
            const rowButton = (
              <button
                type="button"
                className="mail-message-row"
                data-selection-row=""
                data-message-id={hit.id}
                data-unread={hit.is_read ? 'false' : 'true'}
                aria-current={selectedID === hit.id ? 'true' : undefined}
                onFocus={() => setFocusedRowID(hit.id)}
                onBlur={(event) => {
                  if (!listRef.current?.contains(event.relatedTarget as Node | null))
                    setFocusedRowID(null);
                }}
                onClick={() => onSelect(hit.id)}
              >
                {showAccountTag && msgAccount && (
                  <>
                    <span
                      className="mail-account-tag"
                      style={{ '--mail-account-color': msgAccount.color } as CSSProperties}
                      title={msgAccount.name}
                      aria-hidden="true"
                    />
                    <span className="sr-only">{msgAccount.name}, </span>
                  </>
                )}
                {density === 'comfortable' ? (
                  <>
                    <span className="mail-row-lead">
                      <MailSenderAvatar sender={hit.from} photo={senderPhoto} />
                    </span>
                    <span className="mail-row-body">
                      <span className="mail-row-top">
                        <span className="mail-row-sender">
                          <bdi>{senderLabel(hit)}</bdi>
                        </span>
                        {meta}
                      </span>
                      {subject}
                      {snippet}
                      {folder}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="mail-row-top">
                      <span className="mail-row-sender">
                        <bdi>{senderLabel(hit)}</bdi>
                      </span>
                      {meta}
                    </span>
                    {subject}
                    {snippet}
                    {folder}
                  </>
                )}
              </button>
            );
            return (
              <li
                key={hit.id}
                ref={virtualizer.measureElement}
                data-index={vItem.index}
                aria-posinset={vItem.index + 1}
                aria-setsize={hits.length}
                className="mail-row-item"
                data-row-id={hit.id}
                {...extraRowProps}
                style={{
                  ...extraRowProps?.style,
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${offsetY}px)`,
                }}
              >
                {swipeProps ? (
                  <SwipeableRow rowId={hit.id} {...swipeProps}>
                    {rowButton}
                  </SwipeableRow>
                ) : (
                  rowButton
                )}
              </li>
            );
          })}
        </ul>
      )}
      {footer}
    </div>
  );
}

/** What the /mail route hands the Mail page from its address bar. */
export interface MailSearchLink {
  query: string;
  onQueryChange: (query: string) => void;
  openMessageID?: string;
  onMessageOpened: () => void;
}
