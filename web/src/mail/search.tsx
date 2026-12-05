import { skipToken, useInfiniteQuery } from '@tanstack/react-query';
import { ListFilter, Paperclip, Search, Star, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import type { MailAccount } from './api';
import type { MailSelection } from './unified-nav';
import { IconButton, Tip } from '../components/ui/icon-button';
import { Popover } from '../components/ui/popover';
import { HighlightedTextView } from '../drive/search';
import { checkOnClick, keepTextOnShift, RowCheckbox, type RowSelection } from './triage';
import { MailRemoteSearch } from './remote-search';
import { MailListEnd } from './list-end';
import { formatShortDate } from './format';
import './search.css';

export type MailSearchHit = components['schemas']['MailSearchHit'];
type SearchQuery = NonNullable<operations['searchMail']['parameters']['query']>;

const messageIDPattern = /^(msg|thr)_[0-9a-f-]{36}$/;

export async function searchMailRequest(query: SearchQuery, signal: AbortSignal) {
  return requireData(await apiClient.GET('/api/v1/mail/search', { params: { query }, signal }));
}

/**
 * The screen a phone shows over the list: the mailboxes, or the open message.
 * Each is a history entry of its own, so Back returns to the list.
 */
export type MailPhoneScreen = 'mailboxes' | 'message';

/**
 * Reads the Email search (?q=), a message to open (?message=) and the phone
 * screen (?view=) from the address bar.
 */
export function validateMailSearch({ q, message, view }: Record<string, unknown>): {
  q?: string;
  message?: string;
  view?: MailPhoneScreen;
} {
  const query = typeof q === 'number' && Number.isSafeInteger(q) ? String(q) : q;
  return {
    q: typeof query === 'string' && query ? query.slice(0, 1024) : undefined,
    message: typeof message === 'string' && messageIDPattern.test(message) ? message : undefined,
    view: view === 'mailboxes' || view === 'message' ? view : undefined,
  };
}

function browserTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** The filters. Each one adds or removes one search operator in the query text. */
const popoverFilters = [
  { operator: 'is:unread', label: 'Unread' },
  { operator: 'is:flagged', label: 'Flagged' },
  { operator: 'has:attachment', label: 'Has attachment' },
] as const;
const anywhereFilter = { operator: 'in:anywhere', label: 'Include Trash and Spam' } as const;

// Quoted phrases stay whole, so a filter never edits words inside quotes.
function queryTokens(query: string): string[] {
  return query.match(/"[^"]*"|\S+/g) ?? [];
}

function hasOperator(query: string, operator: string): boolean {
  return queryTokens(query).some((token) => token.toLowerCase() === operator);
}

const filterOperators = new Set<string>([...popoverFilters, anywhereFilter].map(({ operator }) => operator));

/**
 * Splits the query into what the User typed and the filters in use. The
 * filters show as chips, never as text in the box. Each filter is removed
 * with the one space before it, so the text keeps a trailing space as typed.
 */
export function splitMailQuery(query: string): { text: string; filters: string[] } {
  const filters: string[] = [];
  let text = '';
  let last = 0;
  for (const match of query.matchAll(/"[^"]*"|\S+/g)) {
    const token = match[0].toLowerCase();
    if (!filterOperators.has(token)) continue;
    const start = match.index > last && /\s/.test(query[match.index - 1] ?? '') ? match.index - 1 : match.index;
    text += query.slice(last, start);
    last = match.index + match[0].length;
    if (!filters.includes(token)) filters.push(token);
  }
  text += query.slice(last);
  return { text: text.trimStart(), filters };
}

function joinMailQuery(text: string, filters: string[]): string {
  if (filters.length === 0) return text;
  return text ? `${text} ${filters.join(' ')}` : filters.join(' ');
}

/**
 * True when the query is only Unread, Flagged or Has attachment, with nothing
 * typed: the list then stays on the folder it shows.
 */
export function isFilterOnlyQuery(query: string): boolean {
  const { text, filters } = splitMailQuery(query);
  return text.trim() === '' && filters.length > 0 && !filters.includes(anywhereFilter.operator);
}

/**
 * The search operators that keep a filter on the list the User is looking
 * at: '' for All Mail, which every search already covers, and null for
 * Snoozed and Scheduled, which search cannot name.
 */
export function mailListScope(selection: MailSelection, accounts: MailAccount[]): string | null {
  if (selection.kind === 'folder') return `folder:${selection.id}`;
  if (selection.kind === 'scheduled') return null;
  switch (selection.id) {
    case 'all_inboxes': {
      const included = accounts.filter((a) => a.include_in_all_inboxes);
      const narrowed = included.length > 0 && included.length < accounts.length;
      return ['in:inbox', ...(narrowed ? included.map((a) => `account:${a.id}`) : [])].join(' ');
    }
    case 'flagged': return 'is:flagged';
    case 'drafts': return 'in:drafts';
    case 'sent': return 'in:sent';
    case 'all_mail': return '';
    default: return null;
  }
}

function toggleOperator(query: string, operator: string): string {
  if (hasOperator(query, operator)) {
    return queryTokens(query).filter((token) => token.toLowerCase() !== operator).join(' ');
  }
  const trimmed = query.trim();
  return trimmed ? `${trimmed} ${operator}` : operator;
}

/** Runs the Email search for the query once typing pauses. */
export function useMailSearch(userID: string, query: string) {
  const q = query.trim();
  const [settled, setSettled] = useState(q);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(q), 180);
    return () => window.clearTimeout(timer);
  }, [q]);
  const ready = q !== '' && q === settled;
  const results = useInfiniteQuery({
    queryKey: ['mail', userID, 'search', settled],
    initialPageParam: undefined as string | undefined,
    queryFn: ready
      ? ({ pageParam, signal }) => searchMailRequest({ q: settled, timezone: browserTimezone(), cursor: pageParam }, signal)
      : skipToken,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });
  const hits = useMemo(
    () => (ready ? results.data?.pages.flatMap((page) => page.items ?? []) ?? [] : []),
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
 * The "Search mail" field at the top of the message list. `/` focuses it
 * through #pillar-filter. It has one clear button: the browser's own is hidden.
 * Escape empties it, and a second Escape leaves it.
 */
export function MailSearchBox({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const { text, filters } = splitMailQuery(value);
  const setText = (next: string) => onChange(joinMailQuery(next, filters));
  return (
    <search aria-label="Search mail" className="mail-search">
      <form
        onSubmit={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (text) setText('');
          else input.current?.blur();
        }}
      >
        <label htmlFor="pillar-filter" className="sr-only">Search mail</label>
        <div className="filter-field mail-search-field">
          <Search aria-hidden="true" size={14} strokeWidth={1.75} />
          <input
            ref={input}
            id="pillar-filter"
            data-testid="pillar-filter"
            type="search"
            name="q"
            placeholder="Search"
            maxLength={1024}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="search"
            value={text}
            onChange={(event) => setText(event.currentTarget.value)}
          />
          {text && (
            <Tip label="Clear search">
              <button
                type="button"
                className="mail-search-clear"
                aria-label="Clear search"
                onClick={() => {
                  setText('');
                  input.current?.focus();
                }}
              >
                <X size={14} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </Tip>
          )}
        </div>
      </form>
    </search>
  );
}

/**
 * The Filter button: Unread, Flagged and Has attachment, plus Include Trash
 * and Spam while a search is running.
 */
export function MailFilterButton({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const searching = splitMailQuery(value).text.trim() !== '' || hasOperator(value, anywhereFilter.operator);
  const options = searching ? [...popoverFilters, anywhereFilter] : popoverFilters;
  const set = options.filter(({ operator }) => hasOperator(value, operator)).length;
  return (
    <Popover
      label="Filter"
      testID="mail-filter"
      className="mail-filter-popover"
      align="end"
      trigger={(
        <IconButton
          icon={ListFilter}
          label="Filter"
          aria-description={set > 0 ? (set === 1 ? '1 filter in use' : `${set} filters in use`) : undefined}
          className="mail-filter-trigger"
          data-active={set > 0 || undefined}
        />
      )}
    >
      <fieldset className="mail-filter-options">
        <legend className="sr-only">Search filters</legend>
        {options.map(({ operator, label }) => (
          <label key={operator} className="mail-filter-option">
            <input
              type="checkbox"
              name="filter"
              value={operator}
              checked={hasOperator(value, operator)}
              onChange={() => onChange(toggleOperator(value, operator))}
            />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
    </Popover>
  );
}

/** The filters that are set, each one removable. Nothing shows when none is. */
export function MailActiveFilters({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const active = [...popoverFilters, anywhereFilter].filter(({ operator }) => hasOperator(value, operator));
  if (active.length === 0) return null;
  return (
    <ul className="mail-active-filters" aria-label="Filters in use">
      {active.map(({ operator, label }) => (
        <li key={operator}>
          <button
            type="button"
            className="mail-filter-chip"
            aria-label={`Remove filter: ${label}`}
            onClick={() => onChange(toggleOperator(value, operator))}
          >
            <span>{label}</span>
            <X size={12} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  );
}

function senderLabel(hit: MailSearchHit): string {
  return hit.from?.name?.trim() || hit.from?.address?.trim() || 'Unknown sender';
}

/** The Email search results that replace the message list while a search is active. */
export function MailSearchResults({ search, scope = 'all', selectedID, checked, onSelect }: {
  search: MailSearchState;
  /**
   * 'list' when filters narrow the list on screen, so rows leave out their
   * folder; 'all mail' when filters had to widen to all mail, which the count
   * says; 'all' for a typed search.
   */
  scope?: 'list' | 'all mail' | 'all';
  selectedID: string | null;
  checked?: RowSelection;
  onSelect: (id: string) => void;
}) {
  const { results, hits, total, ready } = search;
  if (!ready || results.isPending) {
    return <div className="mail-list-empty" role="status"><p>Searching Email…</p></div>;
  }
  // Only with nothing loaded: when a later page fails, the matches stay and
  // the end of the list offers Try again.
  if (results.isError && !results.data) {
    return <div className="mail-list-empty" role="alert"><p>Could not search Email.</p></div>;
  }
  return (
    <div className="mail-message-list-scroll" data-testid="mail-search-results">
      {hits.length === 0
        ? (
          <div className="mail-list-empty" role="status">
            <p>{scope === 'list' ? 'No messages here match these filters.' : 'No messages match this search.'}</p>
          </div>
        )
        : (
          <p className="mail-search-count" role="status">
            {total === 1 ? '1 matching message' : `${total ?? hits.length} matching messages`}
            {scope === 'all mail' && ' in all mail'}
          </p>
        )}
      {hits.length > 0 && (
        <ul className="mail-message-list" role="list" data-selecting={checked && checked.ids.size > 0 ? '' : undefined}>
          {hits.map((hit) => (
            <li
              key={hit.id}
              className={checked ? 'mail-row-item' : undefined}
              data-row-id={hit.id}
              data-selected={checked?.has(hit.id) ? 'true' : undefined}
            >
              {checked && (
                <RowCheckbox
                  checked={checked.has(hit.id)}
                  label={`Select ${hit.subject || '(No subject)'}`}
                  unread={!hit.is_read}
                  onToggle={(range) => checked.toggle(hit.id, range)}
                />
              )}
              <button
                type="button"
                className="mail-message-row"
                data-message-id={hit.id}
                data-unread={hit.is_read ? 'false' : 'true'}
                aria-current={selectedID === hit.id ? 'true' : undefined}
                onMouseDown={checked ? keepTextOnShift : undefined}
                onClick={(event) => {
                  if (!checked || !checkOnClick(event, hit.id, checked, selectedID)) onSelect(hit.id);
                }}
              >
                <span className="mail-row-top">
                  <span className="mail-row-sender">
                    <span className="mail-unread-dot" aria-hidden="true" />
                    <bdi>{senderLabel(hit)}</bdi>
                  </span>
                  <span className="mail-row-meta">
                    {hit.is_flagged && <Star size={13} strokeWidth={1.75} className="mail-flag-icon" aria-label="Flagged" />}
                    {hit.has_attachments && <Paperclip size={13} strokeWidth={1.75} aria-label="Has attachment" />}
                    <time dateTime={hit.received_at}>{formatShortDate(hit.received_at)}</time>
                  </span>
                </span>
                <span className="mail-row-subject">
                  {hit.subject_highlight.text
                    ? <bdi><HighlightedTextView value={hit.subject_highlight} /></bdi>
                    : '(No subject)'}
                </span>
                {hit.excerpt
                  ? <span className="mail-row-snippet"><bdi><HighlightedTextView value={hit.excerpt} /></bdi></span>
                  : hit.snippet && <span className="mail-row-snippet">{hit.snippet}</span>}
                {hit.folder_name && scope !== 'list' && <span className="mail-search-folder"><bdi>{hit.folder_name}</bdi></span>}
              </button>
            </li>
          ))}
        </ul>
      )}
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
      <MailRemoteSearch key={search.query} query={search.query} onFound={() => void results.refetch()} />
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
