import { Archive, Flag, FlagOff, FolderInput, MailCheck, MailOpen, ShieldAlert, ShieldCheck, Trash2, X, XCircle } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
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
  /** Checks or unchecks one row; with range, every row from the last one clicked to this one. */
  toggle: (id: string, range: boolean) => void;
  selectAll: () => void;
  clear: () => void;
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
    (id: string, range: boolean) => {
      setState((prev) => {
        const base = prev.key === scopeKey ? prev : { key: scopeKey, ids: new Set<string>(), anchor: null };
        const next = new Set(base.ids);
        const check = !next.has(id);
        const rows = rowsRef.current;
        const from = base.anchor ? rows.indexOf(base.anchor) : -1;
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

  return useMemo(() => ({ ids, has: (id: string) => ids.has(id), toggle, selectAll, clear }), [ids, toggle, selectAll, clear]);
}

/** The checkbox at the start of a list row. Shift+Click checks a range. */
export function RowCheckbox({
  checked,
  label,
  onToggle,
}: {
  checked: boolean;
  label: string;
  onToggle: (range: boolean) => void;
}) {
  return (
    <span className="mail-row-check">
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

interface ActionButtonSpec {
  action: MailMessageAction;
  label: string;
  icon: ReactNode;
  danger?: boolean;
}

const moveButtons: readonly ActionButtonSpec[] = [
  { action: 'archive', label: 'Archive', icon: <Archive size={15} aria-hidden="true" /> },
  { action: 'not_spam', label: 'Not spam', icon: <ShieldCheck size={15} aria-hidden="true" /> },
  { action: 'trash', label: 'Trash', icon: <Trash2 size={15} aria-hidden="true" /> },
  { action: 'spam', label: 'Spam', icon: <ShieldAlert size={15} aria-hidden="true" /> },
  { action: 'delete', label: 'Delete forever', icon: <XCircle size={15} aria-hidden="true" />, danger: true },
];

/**
 * The bar above the list while rows are checked: how many, and what to do with
 * them.
 */
export function MailBulkBar({
  count,
  available,
  pending,
  onAction,
  onClear,
  onMove,
  children,
}: {
  count: number;
  available: ReadonlySet<MailMessageAction>;
  pending: boolean;
  onAction: (action: MailMessageAction) => void;
  onClear: () => void;
  /** Opens the folder picker (V). */
  onMove?: () => void;
  /** More move controls, such as Snooze, after the move buttons. */
  children?: ReactNode;
}) {
  return (
    <div className="mail-bulk-bar" role="toolbar" aria-label="Selected messages" data-testid="mail-bulk-bar">
      <span className="mail-bulk-count" aria-live="polite">
        {count} selected
      </span>
      <div className="mail-bulk-actions" role="group" aria-label="Move">
        {moveButtons
          .filter((b) => available.has(b.action))
          .map((b) => (
            <button
              key={b.action}
              type="button"
              className="icon-button mail-action-btn"
              data-danger={b.danger ? 'true' : undefined}
              aria-label={b.label}
              title={b.label}
              aria-disabled={pending || undefined}
              onClick={() => !pending && onAction(b.action)}
            >
              {b.icon}
            </button>
          ))}
        {onMove && (
          <button
            type="button"
            className="icon-button mail-action-btn"
            aria-label="Move to folder"
            title="Move to folder (V)"
            aria-disabled={pending || undefined}
            onClick={() => !pending && onMove()}
          >
            <FolderInput size={15} aria-hidden="true" />
          </button>
        )}
        {children}
      </div>
      <span className="mail-bulk-sep" role="separator" aria-orientation="vertical" />
      <div className="mail-bulk-actions" role="group" aria-label="Mark">
        <button type="button" className="icon-button mail-action-btn" aria-label="Mark read" title="Mark read" onClick={() => onAction('mark_read')}>
          <MailCheck size={15} aria-hidden="true" />
        </button>
        <button type="button" className="icon-button mail-action-btn" aria-label="Mark unread" title="Mark unread" onClick={() => onAction('mark_unread')}>
          <MailOpen size={15} aria-hidden="true" />
        </button>
        <button type="button" className="icon-button mail-action-btn" aria-label="Flag" title="Flag" onClick={() => onAction('flag')}>
          <Flag size={15} aria-hidden="true" />
        </button>
        <button type="button" className="icon-button mail-action-btn" aria-label="Unflag" title="Unflag" onClick={() => onAction('unflag')}>
          <FlagOff size={15} aria-hidden="true" />
        </button>
      </div>
      <button type="button" className="icon-button mail-action-btn mail-bulk-clear" aria-label="Clear selection" title="Clear selection" onClick={onClear}>
        <X size={15} aria-hidden="true" />
      </button>
    </div>
  );
}

/** Archive, trash, spam, delete and flag buttons for the open message or conversation. */
export function MailMessageActions({
  available,
  flagged,
  pending,
  onAction,
}: {
  available: ReadonlySet<MailMessageAction>;
  flagged: boolean;
  pending: boolean;
  onAction: (action: MailMessageAction) => void;
}) {
  return (
    <>
      {moveButtons
        .filter((b) => available.has(b.action))
        .map((b) => (
          <button
            key={b.action}
            type="button"
            className="secondary-button mail-toolbar-btn"
            data-danger={b.danger ? 'true' : undefined}
            aria-disabled={pending || undefined}
            onClick={() => !pending && onAction(b.action)}
          >
            {b.icon}
            <span>{b.label}</span>
          </button>
        ))}
      <button
        type="button"
        className="secondary-button mail-toolbar-btn"
        aria-pressed={flagged}
        onClick={() => onAction(flagged ? 'unflag' : 'flag')}
      >
        <Flag size={15} aria-hidden="true" />
        <span>Flag</span>
      </button>
    </>
  );
}
