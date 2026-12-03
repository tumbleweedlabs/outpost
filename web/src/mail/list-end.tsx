import { useEffect, useRef, useState } from 'react';

/** The part of an infinite query the end of a list needs. */
export interface PagedList {
  hasNextPage: boolean;
  isFetching: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  fetchNextPage: () => unknown;
}

// Start loading this far before the end of the list scrolls into view, so
// the next page is usually there by the time the User reaches it.
const LOAD_AHEAD = '600px';

/**
 * The end of an Email list. It loads the next page when the User scrolls
 * near it, says so while that page loads, and says when there is no more.
 *
 * It loads from an effect, not from the observer callback: a refresh that
 * lands mid-load drops the page being loaded, and the callback only runs
 * when the end scrolls in or out of view. The effect runs again when that
 * load ends, so a dropped page is asked for again while the end is in view.
 */
export function MailListEnd({ list, loading, end }: { list: PagedList; loading: string; end: string | undefined }) {
  const marker = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = list;

  useEffect(() => {
    const element = marker.current;
    if (!element) return;
    // scrollMargin grows the list's own scroll box; rootMargin would only
    // grow the viewport, which the list never leaves.
    const options: IntersectionObserverInit & { scrollMargin?: string } = { scrollMargin: LOAD_AHEAD };
    // The last entry is the newest: several changes can arrive in one call.
    const observer = new IntersectionObserver((entries) => setNear(entries.at(-1)?.isIntersecting ?? false), options);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Wait for any fetch to end first. Asking for the next page would cancel a
  // refresh that is bringing in new mail.
  useEffect(() => {
    if (near && hasNextPage && !isFetching && !isFetchNextPageError) void fetchNextPage();
  }, [near, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage]);

  // The marker itself has no role: an empty status region would sit beside
  // the list's own status line and say nothing.
  return (
    <div ref={marker} className="mail-list-end">
      {isFetchNextPageError ? (
        <>
          <span role="status">Older mail could not be loaded.</span>
          <button type="button" className="secondary-button" onClick={() => void fetchNextPage()}>Try again</button>
        </>
      ) : hasNextPage ? (
        // Shown before the fetch starts too, so the line does not flicker in
        // and out between pages.
        <span role="status">{loading}</span>
      ) : (
        end && <span role="status">{end}</span>
      )}
    </div>
  );
}
