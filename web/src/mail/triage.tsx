import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { PillarSelectionBar } from '../shell/pillar-frame';
import { MailThreadBar } from './thread-bar';
import type { MailMessageAction } from './triage-api';
import './triage.css';

/** The actions a folder offers, by the role of the folder the User is looking at. */
export function availableActions(folderRole: string | undefined): ReadonlySet<MailMessageAction> {
  const marks: MailMessageAction[] = ['mark_read', 'mark_unread', 'flag', 'unflag'];
  switch (folderRole) {
    case 'trash':
      return new Set<MailMessageAction>([...marks, 'archive', 'spam', 'delete']);
    case 'spam':
      return new Set<MailMessageAction>([...marks, 'not_spam', 'trash', 'delete']);
    case 'archive':
      return new Set<MailMessageAction>([...marks, 'trash', 'spam']);
    case 'sent':
    case 'drafts':
      return new Set<MailMessageAction>([...marks, 'trash']);
    default:
      return new Set<MailMessageAction>([...marks, 'archive', 'trash', 'spam']);
  }
}

export interface RowSelection {
  ids: ReadonlySet<string>;
  has: (id: string) => boolean;
  /**
   * Checks or unchecks one row; with range, every row from the last one
   * clicked to this one, or from `from` when none was clicked yet.
   */
  toggle: (id: string, range: boolean, from?: string | null) => void;
  selectAll: () => void;
  clear: () => void;
  /** Checks these rows again, as after Undo, if the list is still the one they were checked in. */
  restore: (scopeKey: string, ids: Iterable<string>) => void;
  /** Which list the checks belong to. */
  scopeKey: string;
}

/**
 * Checkbox selection over the rows in view. Rows that leave the view drop out
 * of the selection, and a new folder or view starts empty.
 */
export function useRowSelection(rowIDs: readonly string[], scopeKey: string): RowSelection {
  const [state, setState] = useState<{ key: string; ids: Set<string>; anchor: string | null }>({
    key: scopeKey,
    ids: new Set(),
    anchor: null,
  });
  const current = state.key === scopeKey ? state : { key: scopeKey, ids: new Set<string>(), anchor: null };
  const inView = useMemo(() => new Set(rowIDs), [rowIDs]);
  const ids = useMemo(() => {
    const kept = new Set<string>();
    for (const id of current.ids) if (inView.has(id)) kept.add(id);
    return kept;
  }, [current.ids, inView]);

  const rowsRef = useRef(rowIDs);
  rowsRef.current = rowIDs;

  const toggle = useCallback(
    (id: string, range: boolean, fallback?: string | null) => {
      setState((prev) => {
        const base = prev.key === scopeKey ? prev : { key: scopeKey, ids: new Set<string>(), anchor: null };
        const next = new Set(base.ids);
        const check = !next.has(id);
        const rows = rowsRef.current;
        const anchor = base.anchor ?? fallback ?? null;
        const from = anchor ? rows.indexOf(anchor) : -1;
        const to = rows.indexOf(id);
        if (range && from >= 0 && to >= 0) {
          for (const rowID of rows.slice(Math.min(from, to), Math.max(from, to) + 1)) {
            if (check) next.add(rowID);
            else next.delete(rowID);
          }
        } else if (check) {
          next.add(id);
        } else {
          next.delete(id);
        }
        return { key: scopeKey, ids: next, anchor: id };
      });
    },
    [scopeKey],
  );
  const selectAll = useCallback(() => {
    setState({ key: scopeKey, ids: new Set(rowsRef.current), anchor: null });
  }, [scopeKey]);
  const clear = useCallback(() => {
    setState({ key: scopeKey, ids: new Set(), anchor: null });
  }, [scopeKey]);

  const restore = useCallback((key: string, restored: Iterable<string>) => {
    setState((prev) => {
      if (key !== scopeKey || prev.key !== scopeKey) return prev;
      return { ...prev, ids: new Set([...prev.ids, ...restored]) };
    });
  }, [scopeKey]);

  return useMemo(
    () => ({ ids, has: (id: string) => ids.has(id), toggle, selectAll, clear, restore, scopeKey }),
    [ids, toggle, selectAll, clear, restore, scopeKey],
  );
}

/**
 * Shift+Click on a row checks every row from the last one checked, or from
 * the open one, to it; Ctrl+Click (Cmd+Click on a Mac) checks just that row.
 * Returns true when the click checked rows instead of opening one.
 */
export function checkOnClick(event: ReactMouseEvent, id: string, selection: RowSelection, openID: string | null) {
  if (event.shiftKey) {
    selection.toggle(id, true, openID);
    return true;
  }
  if (event.metaKey || event.ctrlKey) {
    selection.toggle(id, false);
    return true;
  }
  return false;
}

/** Shift+Click selects a range, so it must not also select the row's text. */
export function keepTextOnShift(event: ReactMouseEvent) {
  if (event.shiftKey) event.preventDefault();
}

/**
 * The checkbox at the start of a list row. Shift+Click checks a range. Until
 * the row is hovered or focused, or some row is checked, the gutter shows
 * only the unread dot.
 */
export function RowCheckbox({
  checked,
  label,
  unread = false,
  onToggle,
}: {
  checked: boolean;
  label: string;
  unread?: boolean;
  onToggle: (range: boolean) => void;
}) {
  return (
    <span className="mail-row-check">
      <span className="mail-gutter-dot" data-unread={unread ? 'true' : 'false'} aria-hidden="true" />
      <input
        type="checkbox"
        checked={checked}
        aria-label={label}
        onChange={(event) => onToggle((event.nativeEvent as MouseEvent).shiftKey === true)}
      />
    </span>
  );
}

/** Checks every row in view, or clears the selection when every row is checked. */
export function SelectAllCheckbox({
  selected,
  total,
  onSelectAll,
  onClear,
}: {
  selected: number;
  total: number;
  onSelectAll: () => void;
  onClear: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const all = total > 0 && selected === total;
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = selected > 0 && !all;
  }, [selected, all]);
  return (
    <span className="mail-row-check mail-select-all">
      <input
        ref={ref}
        type="checkbox"
        checked={all}
        disabled={total === 0}
        aria-label="Select all in view"
        onChange={() => (all || selected > 0 ? onClear() : onSelectAll())}
      />
    </span>
  );
}

/**
 * The selection bar that replaces the Pillar bar at the exact same ~44px height
 * while rows are checked: how many, the same toolbar the reader has, acting on
 * all of them, and a way to clear the selection.
 */
export function MailBulkBar({
  count,
  leading,
  onClear,
  ...bar
}: {
  count: number;
  leading?: ReactNode;
  onClear: () => void;
} & Omit<ComponentProps<typeof MailThreadBar>, 'label' | 'onToggleRead'>) {
  return (
    <PillarSelectionBar
      overlay
      count={count}
      leading={leading}
      onClear={onClear}
      testID="mail-bulk-bar"
      className="mail-bulk-bar"
    >
      <MailThreadBar
        {...bar}
        label="Selected messages"
        onToggleRead={() => bar.onAction(bar.unread ? 'mark_read' : 'mark_unread')}
      />
    </PillarSelectionBar>
  );
}
