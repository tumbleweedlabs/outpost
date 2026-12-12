import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MailListEnd } from '../../mail/list-end';
import { ListEnd, resolveListEndMargins, shouldFetchNextPage, type PagedList } from './list-end';

const uiDir = dirname(fileURLToPath(import.meta.url));

function makeList(overrides: Partial<PagedList> = {}): PagedList {
  return {
    hasNextPage: false,
    isFetching: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    fetchNextPage: vi.fn(),
    ...overrides,
  };
}

describe('shouldFetchNextPage', () => {
  it('requests the next page only when near, more pages exist, idle, and not errored', () => {
    expect(shouldFetchNextPage(true, makeList({ hasNextPage: true }))).toBe(true);
    expect(shouldFetchNextPage(false, makeList({ hasNextPage: true }))).toBe(false);
    expect(shouldFetchNextPage(true, makeList({ hasNextPage: false }))).toBe(false);
    // Waits for any in-flight refresh or fetch so realtime refreshes never drop a page.
    expect(shouldFetchNextPage(true, makeList({ hasNextPage: true, isFetching: true }))).toBe(false);
    // Never auto-retries when the next page failed; waits for the user to click Try again.
    expect(shouldFetchNextPage(true, makeList({ hasNextPage: true, isFetchNextPageError: true }))).toBe(false);
  });
});

describe('resolveListEndMargins', () => {
  it('defaults both scrollMargin and rootMargin to 600px and honors overrides', () => {
    expect(resolveListEndMargins()).toEqual({ scrollMargin: '600px', rootMargin: '600px' });
    expect(resolveListEndMargins('240px')).toEqual({ scrollMargin: '240px', rootMargin: '240px' });
    expect(resolveListEndMargins(undefined, '300px')).toEqual({ scrollMargin: '300px', rootMargin: '300px' });
    expect(resolveListEndMargins('600px', '0px')).toEqual({ scrollMargin: '600px', rootMargin: '0px' });
  });
});

describe('ListEnd', () => {
  it('renders an empty non-status marker when all pages are loaded and no end text is given', () => {
    const html = renderToStaticMarkup(<ListEnd list={makeList()} />);
    expect(html).toBe('<div class="list-end"></div>');
    expect(html).not.toContain('role="status"');
  });

  it('renders default and custom loading text while more pages exist', () => {
    const defaultHtml = renderToStaticMarkup(<ListEnd list={makeList({ hasNextPage: true })} />);
    expect(defaultHtml).toBe('<div class="list-end"><span role="status">Loading more…</span></div>');

    const customHtml = renderToStaticMarkup(
      <ListEnd list={makeList({ hasNextPage: true })} loading="Loading more drafts…" testID="mail-drafts-list-end" />,
    );
    expect(customHtml).toBe(
      '<div class="list-end" data-testid="mail-drafts-list-end"><span role="status">Loading more drafts…</span></div>',
    );
  });

  it('renders inline error message and Try again button on next-page failure', () => {
    const html = renderToStaticMarkup(
      <ListEnd
        list={makeList({ hasNextPage: true, isFetchNextPageError: true })}
        error="More drafts could not be loaded."
      />,
    );
    expect(html).toContain('<span role="status" class="list-end-error">More drafts could not be loaded.</span>');
    expect(html).toContain('<button type="button" class="secondary-button">Try again</button>');
  });

  it('disables Try again while a background refresh is in flight and switches to loading during retry', () => {
    const refreshingHtml = renderToStaticMarkup(
      <ListEnd list={makeList({ hasNextPage: true, isFetchNextPageError: true, isFetching: true })} />,
    );
    expect(refreshingHtml).toContain('disabled=""');
    expect(refreshingHtml).toContain('Could not load more.');

    const retryingHtml = renderToStaticMarkup(
      <ListEnd
        list={makeList({ hasNextPage: true, isFetchNextPageError: true, isFetching: true, isFetchingNextPage: true })}
        loading="Loading more drafts…"
      />,
    );
    expect(retryingHtml).toBe('<div class="list-end"><span role="status">Loading more drafts…</span></div>');
    expect(retryingHtml).not.toContain('Try again');
  });

  it('renders optional end status text, compact attribute, custom retryLabel, and className', () => {
    const endHtml = renderToStaticMarkup(
      <ListEnd list={makeList()} end="No more drafts" compact className="custom-end" />,
    );
    expect(endHtml).toBe(
      '<div class="list-end custom-end" data-compact="true"><span role="status">No more drafts</span></div>',
    );

    const retryHtml = renderToStaticMarkup(
      <ListEnd list={makeList({ hasNextPage: true, isFetchNextPageError: true })} retryLabel="Reload page" />,
    );
    expect(retryHtml).toContain('>Reload page</button>');
  });

  it('preserves MailListEnd class hook and error copy', () => {
    const errHtml = renderToStaticMarkup(
      <MailListEnd
        list={makeList({ hasNextPage: true, isFetchNextPageError: true })}
        loading="Loading older mail…"
        end="No more mail"
      />,
    );
    expect(errHtml).toContain('class="list-end mail-list-end"');
    expect(errHtml).toContain('Older mail could not be loaded.');
    expect(errHtml).toContain('>Try again</button>');

    const endHtml = renderToStaticMarkup(
      <MailListEnd list={makeList()} loading="Loading older mail…" end="No more mail" />,
    );
    expect(endHtml).toBe('<div class="list-end mail-list-end"><span role="status">No more mail</span></div>');
  });

  it('keeps shared .list-end styles in components.ui and removes old manual button CSS', () => {
    const listEndCss = readFileSync(resolve(uiDir, 'list-end.css'), 'utf8');
    expect(listEndCss).toContain('@reference "../../styles.css";');
    expect(listEndCss).toContain('@layer components.ui');
    expect(listEndCss).toContain('min-block-size: 1px;');
    expect(listEndCss).toContain('.list-end:not(:empty)');

    const mailCss = readFileSync(resolve(uiDir, '../../mail/mail.css'), 'utf8');
    expect(mailCss).not.toContain('.mail-list-end');

    const draftsCss = readFileSync(resolve(uiDir, '../../mail/drafts/drafts.css'), 'utf8');
    expect(draftsCss).not.toContain('.drafts-more');

    const scheduledCss = readFileSync(resolve(uiDir, '../../mail/scheduled/scheduled.css'), 'utf8');
    expect(scheduledCss).not.toContain('.scheduled-more');
  });
});
