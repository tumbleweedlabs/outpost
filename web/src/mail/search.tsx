import { skipToken, useInfiniteQuery } from '@tanstack/react-query';
import { Paperclip, Search, Star, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import { HighlightedTextView } from '../drive/search';
import { checkOnClick, keepTextOnShift, RowCheckbox, type RowSelection } from './triage';
import { MailRemoteSearch } from './remote-search';
import { MailListEnd } from './list-end';
import './search.css';

export type MailSearchHit = components['schemas']['MailSearchHit'];
type SearchQuery = NonNullable<operations['searchMail']['parameters']['query']>;

const messageIDPattern = /^(msg|thr)_[0-9a-f-]{36}$/;

export async function searchMailRequest(query: SearchQuery, signal: AbortSignal) {
  return requireData(await apiClient.GET('/api/v1/mail/search', { params: { query }, signal }));
}

/** Reads the Email search (?q=) and a message to open (?message=) from the address bar. */
export function validateMailSearch({ q, message }: Record<string, unknown>): { q?: string; message?: string } {
  const query = typeof q === 'number' && Number.isSafeInteger(q) ? String(q) : q;
  return {
    q: typeof query === 'string' && query ? query.slice(0, 1024) : undefined,
    message: typeof message === 'string' && messageIDPattern.test(message) ? message : undefined,
  };
}

function browserTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** The filter chips. Each one adds or removes one search operator in the query text. */
const chips = [
  { operator: 'is:unread', label: 'Unread' },
  { operator: 'is:flagged', label: 'Flagged' },
  { operator: 'has:attachment', label: 'Has attachment' },
  { operator: 'in:anywhere', label: 'Include Trash and Spam' },
] as const;

// Quoted phrases stay whole, so a chip never edits words inside quotes.
function queryTokens(query: string): string[] {
  return query.match(/"[^"]*"|\S+/g) ?? [];
}

function hasOperator(query: string, operator: string): boolean {
  return queryTokens(query).some((token) => token.toLowerCase() === operator);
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

/** The Email search field and its filter chips. `/` focuses the field through #pillar-filter. */
export function MailSearchBox({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <search aria-label="Search Email" className="mail-search">
      <form
        onSubmit={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing || !value) return;
          event.preventDefault();
          onChange('');
        }}
      >
        <label htmlFor="pillar-filter" className="sr-only">Search Email</label>
        <div className="filter-field">
          <Search aria-hidden="true" size={16} />
          <input
            id="pillar-filter"
            data-testid="pillar-filter"
            type="search"
            name="q"
            placeholder="Search Email"
            maxLength={1024}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="search"
            value={value}
            onChange={(event) => onChange(event.currentTarget.value)}
          />
          {value && (
            <button type="button" className="mail-search-clear" aria-label="Clear search" onClick={() => onChange('')}>
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
        <fieldset className="mail-search-chips">
          <legend className="sr-only">Search filters</legend>
          {chips.map(({ operator, label }) => (
            <label key={operator} className="mail-search-chip">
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
      </form>
    </search>
  );
}

function senderLabel(hit: MailSearchHit): string {
  return hit.from?.name?.trim() || hit.from?.address?.trim() || 'Unknown sender';
}

function shortDate(iso: string): string {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return iso;
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat(undefined, sameYear
    ? { month: 'short', day: 'numeric' }
    : { year: 'numeric', month: 'short', day: 'numeric' }).format(date);
}

/** The Email search results that replace the message list while a search is active. */
export function MailSearchResults({ search, selectedID, checked, onSelect }: {
  search: MailSearchState;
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
        ? <div className="mail-list-empty" role="status"><p>No messages match this search.</p></div>
        : (
          <p className="mail-search-count" role="status">
            {total === 1 ? '1 matching message' : `${total ?? hits.length} matching messages`}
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
                    {hit.is_flagged && <Star size={13} className="mail-flag-icon" aria-label="Flagged" />}
                    {hit.has_attachments && <Paperclip size={13} aria-label="Has attachment" />}
                    <time dateTime={hit.received_at}>{shortDate(hit.received_at)}</time>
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
                {hit.folder_name && <span className="mail-search-folder"><bdi>{hit.folder_name}</bdi></span>}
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
