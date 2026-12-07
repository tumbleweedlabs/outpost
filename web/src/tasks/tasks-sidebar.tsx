import { Archive, CalendarClock, Columns3, Sun, Trash2 } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import type { TaskCounts, TaskTagCount } from './api/types';
import type { TasksSearch, TasksView } from './search-params';
import './sidebar.css';

export function SideLink({
  icon: Icon,
  label,
  count,
  active,
  testID,
  onClick,
}: {
  icon: typeof Sun;
  label: string;
  count?: number;
  active: boolean;
  testID?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="tasks-side-link"
      aria-current={active ? 'page' : undefined}
      data-testid={testID}
      onClick={onClick}
    >
      <Icon size={15} aria-hidden="true" />
      <span>{label}</span>
      {count !== undefined && count > 0 && (
        <span className="tasks-side-count" data-testid={testID ? `${testID}-count` : undefined}>
          {count}
        </span>
      )}
    </button>
  );
}

export interface TaskTagBranch extends TaskTagCount {
  children: TaskTagBranch[];
}

function buildTaskTagTree(tags: readonly TaskTagCount[]): TaskTagBranch[] {
  const branches = new Map<string, TaskTagBranch>();
  const roots: TaskTagBranch[] = [];
  for (const tag of tags) {
    const branch: TaskTagBranch = { ...tag, children: [] };
    branches.set(tag.path, branch);
    const parentIdx = tag.path.lastIndexOf('/');
    const parent = parentIdx > 0 ? branches.get(tag.path.slice(0, parentIdx)) : undefined;
    (parent?.children ?? roots).push(branch);
  }
  return roots;
}

export function TasksSidebarTagBranches({
  items,
  selectedSet,
  depth,
  onToggleTag,
}: {
  items: readonly TaskTagBranch[];
  selectedSet: ReadonlySet<string>;
  depth: number;
  onToggleTag: (path: string, multi: boolean) => void;
}) {
  return (
    <ul className="tasks-tag-tree" data-depth={depth}>
      {items.map((tag) => {
        const active = selectedSet.has(tag.path);
        return (
          <li key={tag.path}>
            <button
              type="button"
              className="tasks-side-link tasks-side-tag"
              data-nested={depth > 0 ? 'true' : undefined}
              data-testid={`tasks-side-tag-${tag.path}`}
              aria-pressed={active}
              onClick={(event) => onToggleTag(tag.path, event.metaKey || event.ctrlKey)}
            >
              <bdi>#{tag.path}</bdi>
              <span className="tasks-side-count">{tag.count}</span>
            </button>
            {tag.children.length > 0 && (
              <TasksSidebarTagBranches
                items={tag.children}
                selectedSet={selectedSet}
                depth={depth + 1}
                onToggleTag={onToggleTag}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function TasksSidebarTags({
  tags,
  selectedTags,
  onToggleTag,
}: {
  tags: readonly TaskTagCount[];
  selectedTags: readonly string[];
  onToggleTag: (path: string, multi: boolean) => void;
}) {
  const tree = useMemo(() => buildTaskTagTree(tags), [tags]);
  const selectedSet = useMemo(() => new Set(selectedTags), [selectedTags]);
  if (tree.length === 0) {
    return <p className="tasks-sidebar-empty">No tags yet</p>;
  }
  return (
    <div data-testid="tasks-sidebar-tags">
      <TasksSidebarTagBranches
        items={tree}
        selectedSet={selectedSet}
        depth={0}
        onToggleTag={onToggleTag}
      />
    </div>
  );
}

export function TasksSidebar({
  view,
  counts,
  taskTags,
  activeTags,
  sidebarTagsSlot,
  onNavigateView,
  onToggleTag,
}: {
  view: TasksView;
  counts?: TaskCounts;
  taskTags: readonly TaskTagCount[];
  activeTags: readonly string[];
  sidebarTagsSlot?: ReactNode;
  onNavigateView: (patch: TasksSearch) => void;
  onToggleTag: (path: string, multi: boolean) => void;
}) {
  return (
    <nav className="tasks-sidebar" aria-label="Task views" data-testid="tasks-sidebar">
      <SideLink
        icon={Columns3}
        label="Board"
        active={view === 'board' || view === 'list'}
        onClick={() => onNavigateView({ view: 'board' })}
      />
      <SideLink
        icon={Sun}
        label="Today"
        count={counts?.today_count}
        active={view === 'today'}
        testID="tasks-side-today"
        onClick={() => onNavigateView({ view: 'today' })}
      />
      <SideLink
        icon={CalendarClock}
        label="Upcoming"
        count={counts?.upcoming_count}
        active={view === 'upcoming'}
        testID="tasks-side-upcoming"
        onClick={() => onNavigateView({ view: 'upcoming' })}
      />
      <SideLink
        icon={Archive}
        label="Archive"
        active={view === 'archive'}
        testID="tasks-side-archive"
        onClick={() => onNavigateView({ view: 'archive' })}
      />
      <SideLink
        icon={Trash2}
        label="Trash"
        active={view === 'trash'}
        testID="tasks-side-trash"
        onClick={() => onNavigateView({ view: 'trash' })}
      />
      <h2 className="tasks-sidebar-heading">Tags</h2>
      {sidebarTagsSlot ?? (
        <TasksSidebarTags
          tags={taskTags}
          selectedTags={activeTags}
          onToggleTag={onToggleTag}
        />
      )}
    </nav>
  );
}
