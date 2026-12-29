import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ListStatus, type CursorListStatus } from './pagination';

function makeList(overrides: Partial<CursorListStatus> = {}): CursorListStatus {
  return {
    items: [],
    error: null,
    isPending: false,
    isFetching: false,
    hasNextPage: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
    ...overrides,
  };
}

describe('ListStatus', () => {
  it('renders loading status while initial page is pending', () => {
    const html = renderToStaticMarkup(
      <ListStatus list={makeList({ isPending: true, isFetching: true })} empty="Nothing here." />,
    );
    expect(html).toBe('<p role="status">Loading…</p>');
  });

  it('renders the empty copy when loaded with no items and no error', () => {
    const html = renderToStaticMarkup(<ListStatus list={makeList()} empty="No active sessions." />);
    expect(html).toBe('<p class="muted">No active sessions.</p>');
  });

  it('renders ActionError and Retry when the initial fetch fails', () => {
    const html = renderToStaticMarkup(
      <ListStatus
        list={makeList({ error: new Error('Server unreachable') })}
        empty="No active sessions."
      />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('Server unreachable');
    expect(html).toContain('>Retry</button>');
    expect(html).not.toContain('Try again');
  });

  it('renders ListEnd without a manual Load more button when more pages exist', () => {
    const html = renderToStaticMarkup(
      <ListStatus
        list={makeList({ items: [{ id: '1' }], hasNextPage: true })}
        empty="No active sessions."
        testID="sessions-list-end"
      />,
    );
    expect(html).toBe(
      '<div class="list-end" data-testid="sessions-list-end"><span role="status">Loading more…</span></div>',
    );
    expect(html).not.toContain('Load more');
  });

  it('renders inline ListEnd error and Try again without duplicating ActionError on next-page failure', () => {
    const html = renderToStaticMarkup(
      <ListStatus
        list={makeList({
          items: [{ id: '1' }],
          hasNextPage: true,
          isFetchNextPageError: true,
          error: new Error('500 Internal Server Error'),
        })}
        empty="No active sessions."
        testID="sessions-list-end"
      />,
    );
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('>Retry</button>');
    expect(html).toContain(
      '<span role="status" class="list-end-error">Could not load more.</span>',
    );
    expect(html).toContain('<button type="button" class="secondary-button">Try again</button>');
  });

  it('renders nothing extra once all items have loaded and no end message is set', () => {
    const html = renderToStaticMarkup(
      <ListStatus
        list={makeList({ items: [{ id: '1' }], hasNextPage: false })}
        empty="No active sessions."
      />,
    );
    expect(html).toBe('');
  });
});
