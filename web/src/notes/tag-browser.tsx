import { ChevronRight } from 'lucide-react';
import { useMemo, useState } from 'react';
import { isIndexing } from '../drive/listing';
import { useNoteTags } from './api';
import { MAX_NOTE_SEARCH_TAGS } from './search-query';

export const INITIAL_VISIBLE_TAGS = 10;

export function TagBrowser({ userID, selected, onToggle }: {
  userID: string;
  selected: readonly string[];
  onToggle: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const tags = useNoteTags(userID, open || selected.length > 0, { sort: 'count' });
  const items = useMemo(
    () => tags.data?.pages.flatMap((page) => page.items ?? []),
    [tags.data],
  );
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const atLimit = selectedSet.size >= MAX_NOTE_SEARCH_TAGS;
  const visibleItems = items ? (expanded ? items : items.slice(0, INITIAL_VISIBLE_TAGS)) : undefined;
  const hasHiddenLoaded = Boolean(items && !expanded && items.length > INITIAL_VISIBLE_TAGS);
  const canShowMore = hasHiddenLoaded || Boolean(tags.hasNextPage);
  const canShowLess = Boolean(items && expanded && items.length > INITIAL_VISIBLE_TAGS);

  function handleShowMore() {
    if (hasHiddenLoaded) {
      setExpanded(true);
      return;
    }
    if (tags.hasNextPage) {
      setExpanded(true);
      void tags.fetchNextPage();
    }
  }

  return (
    <details className="notes-tag-browser" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <span className="notes-tag-chevron" aria-hidden="true"><ChevronRight size={14} /></span>
        Tags
      </summary>
      {tags.isPending && <p className="drive-tree-status">Loading tags…</p>}
      {isIndexing(tags.error) && <p className="drive-tree-status">Indexing notes…</p>}
      {tags.isError && !isIndexing(tags.error) && (
        <button type="button" className="secondary-button" onClick={() => void tags.refetch()}>Reload tags</button>
      )}
      {items?.length === 0 && <p className="drive-tree-status">No tags yet.</p>}
      {visibleItems && visibleItems.length > 0 && (
        <div className="notes-tag-pills" role="group" aria-label="Filter notes by tag" data-testid="notes-tag-pills">
          {visibleItems.map((tag) => {
            const active = selectedSet.has(tag.path);
            return (
              <button
                key={tag.path}
                type="button"
                className="notes-tag-pill"
                aria-pressed={active}
                disabled={!active && atLimit}
                onClick={() => onToggle(tag.path)}
              >
                <bdi className="notes-tag-pill-label">#{tag.path}</bdi>{' '}
                <span className="notes-tag-pill-count">{tag.count}</span>
              </button>
            );
          })}
        </div>
      )}
      {tags.isFetchNextPageError && <p className="drive-tree-status" role="alert">Could not load more tags.</p>}
      {(canShowMore || canShowLess) && (
        <div className="notes-tag-actions">
          {canShowMore && (
            <button
              type="button"
              className="notes-tag-toggle"
              disabled={!hasHiddenLoaded && tags.isFetchingNextPage}
              onClick={handleShowMore}
            >
              {!hasHiddenLoaded && tags.isFetchingNextPage ? 'Loading…' : 'Show more'}
            </button>
          )}
          {canShowLess && (
            <button
              type="button"
              className="notes-tag-toggle"
              onClick={() => setExpanded(false)}
            >
              Show less
            </button>
          )}
        </div>
      )}
    </details>
  );
}
