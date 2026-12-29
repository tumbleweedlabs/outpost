import { useEffect, useRef, useState } from 'react';
import './list-end.css';

/** The part of an infinite query the end of a list needs. */
export interface PagedList {
  hasNextPage: boolean;
  isFetching: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  fetchNextPage: () => unknown;
}

/** Props for the shared scroll-triggered pagination marker `ListEnd`. */
export interface ListEndProps {
  /** Infinite query state and pagination action. */
  list: PagedList;
  /** Status text shown while another page is available or loading. Defaults to "Loading more…". */
  loading?: string;
  /** Status text shown when the next-page fetch fails, paired with Try again. Defaults to "Could not load more.". */
  error?: string;
  /** Optional status text shown once all pages have loaded. */
  end?: string;
  /** Label for the inline retry button shown when a next-page fetch fails. Defaults to "Try again". */
  retryLabel?: string;
  /** Margin around nested scroll containers for load-ahead (defaults to `rootMargin` or "600px"). */
  scrollMargin?: string;
  /** Margin around the observer root / viewport for load-ahead (defaults to `scrollMargin` or "600px"). */
  rootMargin?: string;
  /** Tighter padding for compact containers such as sidebars, trees, or pickers. */
  compact?: boolean;
  /** Extra CSS class name(s) appended to `.list-end`. */
  className?: string;
  /** Optional `data-testid` for the marker container. */
  testID?: string;
}

// Start loading this far before the end of the list scrolls into view, so
// the next page is usually there by the time the User reaches it.
const DEFAULT_LOAD_AHEAD = '600px';
const DEFAULT_LOADING = 'Loading more…';
const DEFAULT_ERROR = 'Could not load more.';
const DEFAULT_RETRY_LABEL = 'Try again';

/** Resolve the observer's nested-container and root load-ahead margins. */
export function resolveListEndMargins(
  scrollMargin?: string,
  rootMargin?: string,
): { scrollMargin: string; rootMargin: string } {
  return {
    scrollMargin: scrollMargin ?? rootMargin ?? DEFAULT_LOAD_AHEAD,
    rootMargin: rootMargin ?? scrollMargin ?? DEFAULT_LOAD_AHEAD,
  };
}

/** Whether `ListEnd` should automatically request the next page now. */
export function shouldFetchNextPage(
  near: boolean,
  list: Pick<PagedList, 'hasNextPage' | 'isFetching' | 'isFetchNextPageError'>,
): boolean {
  return near && list.hasNextPage && !list.isFetching && !list.isFetchNextPageError;
}

/**
 * The end of a paginated list. It loads the next page when the User scrolls
 * near it, says so while that page loads, offers an inline Try again button
 * on failure without infinite retries, and optionally says when there is no more.
 *
 * It loads from an effect, not from the observer callback: a realtime refresh
 * that lands mid-load drops the page being loaded, and the callback only runs
 * when the end scrolls in or out of view. The effect runs again when that
 * load ends, so a dropped page is asked for again while the end is in view.
 */
export function ListEnd({
  list,
  loading = DEFAULT_LOADING,
  error = DEFAULT_ERROR,
  end,
  retryLabel = DEFAULT_RETRY_LABEL,
  scrollMargin,
  rootMargin,
  compact = false,
  className,
  testID,
}: ListEndProps) {
  const marker = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const { hasNextPage, isFetching, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = list;
  const margins = resolveListEndMargins(scrollMargin, rootMargin);

  useEffect(() => {
    const element = marker.current;
    if (!element || typeof IntersectionObserver === 'undefined') return;
    // scrollMargin grows nested scroll boxes (e.g. a pane's overflow-y container);
    // rootMargin grows the viewport itself (for document-scrolled lists and so
    // targets preloaded past a full-height pane aren't clipped by the viewport).
    const options: IntersectionObserverInit & { scrollMargin?: string } = {
      rootMargin: margins.rootMargin,
      scrollMargin: margins.scrollMargin,
    };
    // The last entry is the newest: several changes can arrive in one call.
    const observer = new IntersectionObserver(
      (entries) => setNear(entries.at(-1)?.isIntersecting ?? false),
      options,
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [margins.rootMargin, margins.scrollMargin]);

  // Wait for any fetch to end first. Asking for the next page would cancel a
  // refresh that is bringing in new items. Never auto-retry on error.
  //
  // Confirm intersection with a one-shot IntersectionObserver before calling
  // fetchNextPage: when a page finishes loading and inserts new rows, React
  // commits `isFetching: false` before the browser runs its next frame to
  // update `near`. Verifying post-layout geometry stops one scroll from
  // cascading through every remaining page, while still retrying a page that a
  // mid-load realtime refresh dropped while the marker stayed in view.
  useEffect(() => {
    const element = marker.current;
    if (
      !element ||
      typeof IntersectionObserver === 'undefined' ||
      !shouldFetchNextPage(near, { hasNextPage, isFetching, isFetchNextPageError })
    ) {
      return;
    }
    const options: IntersectionObserverInit & { scrollMargin?: string } = {
      rootMargin: margins.rootMargin,
      scrollMargin: margins.scrollMargin,
    };
    const verify = new IntersectionObserver((entries) => {
      verify.disconnect();
      if (entries.at(-1)?.isIntersecting) {
        void fetchNextPage();
      } else {
        setNear(false);
      }
    }, options);
    verify.observe(element);
    return () => verify.disconnect();
  }, [
    near,
    hasNextPage,
    isFetching,
    isFetchNextPageError,
    fetchNextPage,
    margins.rootMargin,
    margins.scrollMargin,
  ]);

  const showError = isFetchNextPageError && !isFetchingNextPage;
  const showLoading = !showError && (isFetchingNextPage || hasNextPage);
  const classes = className ? `list-end ${className}` : 'list-end';

  // The marker itself has no role: an empty status region would sit beside
  // the list's own status line and say nothing.
  return (
    <div
      ref={marker}
      className={classes}
      data-compact={compact ? 'true' : undefined}
      data-testid={testID}
    >
      {showError ? (
        <>
          <span role="status" className="list-end-error">
            {error}
          </span>
          <button
            type="button"
            className="secondary-button"
            disabled={isFetching}
            onClick={() => void fetchNextPage()}
          >
            {retryLabel}
          </button>
        </>
      ) : showLoading ? (
        // Shown before the fetch starts too, so the line does not flicker in
        // and out between pages.
        <span role="status">{loading}</span>
      ) : (
        end && <span role="status">{end}</span>
      )}
    </div>
  );
}
