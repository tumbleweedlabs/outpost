import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { isIndexing } from '../drive/listing';
import { useNoteTags, type NoteTag } from './api';

interface TagBranch extends NoteTag {
  children: TagBranch[];
}

function tagTree(tags: readonly NoteTag[]): TagBranch[] {
  const branches = new Map<string, TagBranch>();
  const roots: TagBranch[] = [];
  for (const tag of tags) {
    const branch: TagBranch = { ...tag, children: [] };
    branches.set(tag.path, branch);
    const parent = branches.get(tag.path.slice(0, tag.path.lastIndexOf('/')));
    (parent?.children ?? roots).push(branch);
  }
  return roots;
}

function TagBranches({ items, selected, onSelect }: {
  items: readonly TagBranch[]; selected?: string; onSelect: (path?: string) => void;
}) {
  return (
    <ul className="notes-tag-tree">
      {items.map((tag) => (
        <li key={tag.path}>
          <button type="button" aria-pressed={selected === tag.path}
            onClick={() => onSelect(selected === tag.path ? undefined : tag.path)}>
            <bdi>#{tag.path}</bdi> <span>{tag.count}</span>
          </button>
          {tag.children.length > 0 && <TagBranches items={tag.children} selected={selected} onSelect={onSelect} />}
        </li>
      ))}
    </ul>
  );
}

export function TagBrowser({ userID, selected, onSelect }: {
  userID: string; selected?: string; onSelect: (path?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const tags = useNoteTags(userID, open || Boolean(selected));
  const items = tags.data?.pages.flatMap((page) => page.items ?? []);
  return (
    <details className="notes-tag-browser" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary><span className="notes-tag-chevron" aria-hidden="true"><ChevronRight size={14} /></span>Tags</summary>
      {tags.isPending && <p className="drive-tree-status">Loading tags…</p>}
      {isIndexing(tags.error) && <p className="drive-tree-status">Indexing notes…</p>}
      {tags.isError && !isIndexing(tags.error) &&
        <button type="button" className="secondary-button" onClick={() => void tags.refetch()}>Reload tags</button>}
      {items?.length === 0 && <p className="drive-tree-status">No tags yet.</p>}
      {items && <TagBranches items={tagTree(items)} selected={selected} onSelect={onSelect} />}
      {tags.hasNextPage && <button type="button" className="secondary-button" disabled={tags.isFetchingNextPage}
        onClick={() => void tags.fetchNextPage()}>{tags.isFetchingNextPage ? 'Loading…' : 'Load more tags'}</button>}
    </details>
  );
}
