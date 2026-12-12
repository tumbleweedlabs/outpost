import { InfiniteQueryObserver, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PagedList } from '../components/ui/list-end';
import type { CalendarResource } from './dates';
import { CalendarTrashView, type TrashedCalendarEventItem } from './calendar-trash-view';
import { CalendarSearchPanel, type CalendarSearchHit } from './search';

const calendar: CalendarResource = {
  id: 'cal-1',
  name: 'Work',
  slug: 'work',
  color: '#3b82f6',
  dav_exposed: true,
  hidden: false,
  order: 0,
  read_only: false,
  etag: '"cal-1"',
};

function makeHit(index: number): CalendarSearchHit {
  return {
    id: `ev-${index}`,
    calendar_id: calendar.id,
    calendar: calendar.name,
    start: `2027-03-${String(10 + (index % 15)).padStart(2, '0')}T09:00:00Z`,
    summary_highlight: {
      text: `Paged summit ${index}`,
      spans: [{ start: 6, end: 12 }],
    },
  };
}

function makeTrashItem(index: number): TrashedCalendarEventItem {
  return {
    id: `trash-${index}`,
    calendar_id: calendar.id,
    calendar_name: calendar.name,
    calendar_color: calendar.color,
    summary: `Trashed event ${index}`,
    starts_at: '2027-03-16T10:00:00Z',
    deleted_at: '2027-03-15T10:00:00Z',
  };
}

function makePagedList(overrides: Partial<PagedList> = {}): PagedList {
  return {
    hasNextPage: false,
    isFetching: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    fetchNextPage: () => undefined,
    ...overrides,
  };
}

function renderSearchPanel(client: QueryClient, query = 'summit') {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <CalendarSearchPanel
        userID="user-1"
        timezone="UTC"
        calendars={[calendar]}
        query={query}
        format="12h"
        today="2027-03-15"
        project={(start) => start.replace(/Z$/, '')}
        close={() => {}}
        onPick={() => {}}
      />
    </QueryClientProvider>,
  );
}

function textOf(html: string): string {
  return html.replace(/<[^>]+>/g, '');
}

function makeTestClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Infinity,
        refetchOnMount: false,
        retryOnMount: false,
      },
    },
  });
}

describe('CalendarSearchPanel pagination with ListEnd', () => {
  it('renders ListEnd loading state without a manual Load more matches button when more pages exist', () => {
    const client = makeTestClient();
    client.setQueryData(['calendar', 'user-1', 'search', 'summit', '', '', '', 'UTC'], {
      pages: [{ items: [makeHit(1)], next_cursor: 'cursor-2', has_more: true, incomplete: false }],
      pageParams: [undefined],
    });

    const html = renderSearchPanel(client);
    expect(textOf(html)).toContain('Paged summit 1');
    expect(html).toContain('data-testid="calendar-search-list-end"');
    expect(html).toContain('data-compact="true"');
    expect(html).toContain('Loading more matches…');
    expect(html).not.toContain('Load more matches');
  });

  it('preserves loaded matches and renders inline ListEnd error with Try again when next page fails', async () => {
    const client = makeTestClient();
    const queryKey = ['calendar', 'user-1', 'search', 'summit', '', '', '', 'UTC'];
    let call = 0;
    const observer = new InfiniteQueryObserver(client, {
      queryKey,
      initialPageParam: undefined as string | undefined,
      queryFn: async () => {
        call += 1;
        if (call === 1) {
          return { items: [makeHit(1), makeHit(2)], next_cursor: 'cursor-2', has_more: true, incomplete: false };
        }
        throw new Error('page 2 failed');
      },
      getNextPageParam: (page) => page.next_cursor ?? undefined,
    });

    await observer.refetch();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().isFetchNextPageError).toBe(true);

    const html = renderSearchPanel(client);
    expect(textOf(html)).toContain('Paged summit 1');
    expect(textOf(html)).toContain('Paged summit 2');
    expect(html).toContain('More matches could not be loaded.');
    expect(html).toContain('Try again');
    expect(html).not.toContain('Could not search Calendar.');
    expect(html).not.toContain('Load more matches');
  });

  it('renders top-level alert without ListEnd when the initial search fails', async () => {
    const client = makeTestClient();
    const queryKey = ['calendar', 'user-1', 'search', 'summit', '', '', '', 'UTC'];
    const observer = new InfiniteQueryObserver(client, {
      queryKey,
      initialPageParam: undefined as string | undefined,
      queryFn: async () => {
        throw new Error('boom');
      },
      getNextPageParam: () => undefined,
    });

    await observer.refetch();

    const html = renderSearchPanel(client);
    expect(html).toContain('Could not search Calendar.');
    expect(html).not.toContain('calendar-search-list-end');
  });

  it('renders end-of-list status once multiple pages have finished loading', () => {
    const client = makeTestClient();
    client.setQueryData(['calendar', 'user-1', 'search', 'summit', '', '', '', 'UTC'], {
      pages: [
        { items: [makeHit(1)], next_cursor: 'cursor-2', has_more: true, incomplete: false },
        { items: [makeHit(2)], next_cursor: null, has_more: false, incomplete: false },
      ],
      pageParams: [undefined, 'cursor-2'],
    });

    const html = renderSearchPanel(client);
    expect(textOf(html)).toContain('Paged summit 1');
    expect(textOf(html)).toContain('Paged summit 2');
    expect(html).toContain('No more matches');
  });
});

describe('CalendarTrashView pagination with ListEnd', () => {
  const baseProps = {
    items: [makeTrashItem(1)],
    retentionDays: 30,
    timezone: 'UTC',
    format: '12h' as const,
    loading: false,
    error: null,
    pageCount: 1,
    pendingRestore: false,
    pendingPermanentDelete: false,
    pendingEmptyTrash: false,
    onRetry: () => {},
    onRestore: () => {},
    onPermanentDelete: async () => {},
    onEmptyTrash: async () => {},
  };

  it('renders ListEnd without a manual Load more button when more trashed pages exist', () => {
    const html = renderToStaticMarkup(
      <CalendarTrashView {...baseProps} list={makePagedList({ hasNextPage: true })} />,
    );
    expect(html).toContain('Trashed event 1');
    expect(html).toContain('data-testid="calendar-trash-list-end"');
    expect(html).toContain('Loading more trashed events…');
    expect(html).not.toContain('calendar-trash-load-more');
    expect(html).not.toContain('>Load more<');
  });

  it('preserves loaded trashed events and shows inline Try again on next-page failure', () => {
    const html = renderToStaticMarkup(
      <CalendarTrashView
        {...baseProps}
        list={makePagedList({ hasNextPage: true, isFetchNextPageError: true })}
      />,
    );
    expect(html).toContain('Trashed event 1');
    expect(html).toContain('More trashed events could not be loaded.');
    expect(html).toContain('Try again');
    expect(html).not.toContain('Could not load Trash.');
  });

  it('shows end-of-list status once multiple pages have loaded', () => {
    const html = renderToStaticMarkup(
      <CalendarTrashView {...baseProps} pageCount={2} list={makePagedList()} />,
    );
    expect(html).toContain('No more trashed events');
  });
});
