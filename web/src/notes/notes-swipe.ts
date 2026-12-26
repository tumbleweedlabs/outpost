import { Pin, PinOff, Trash2 } from 'lucide-react';
import { createElement } from 'react';
import type { SwipeableRowAction } from '../components/ui/swipeable-row';
import type { NotesView } from './navigation';

export type NotesSwipeViewKind = NotesView['kind'] | 'search';

export interface NoteRowSwipeConfig {
  readonly enabled: boolean;
  readonly leftActions: readonly SwipeableRowAction[];
  readonly rightActions: readonly SwipeableRowAction[];
}

/**
 * Resolves a Notes Search hit's pinned state from cached list queries, falling
 * back to a local optimistic override when the note wasn't in a cached list query.
 */
export function resolveSearchHitPinned(
  noteID: string,
  cachedNote: { readonly pinned: boolean } | undefined,
  overrides: Readonly<Record<string, boolean>>,
): boolean {
  if (cachedNote !== undefined) return cachedNote.pinned;
  return overrides[noteID] ?? false;
}

/**
 * Builds Notes List touch swipe actions matching ADR-0038 Section 5:
 * - Right swipe: Pin / Unpin (`removing` when unpinning inside Pinned view, `in-place` elsewhere).
 * - Left swipe: Trash (`removing`, danger, canonical 8s Undo toast + Share Link confirmation).
 */
export function buildNoteRowSwipeActions({
  note,
  pinned,
  viewKind,
  canDelete,
  touchSelecting,
  onPin,
  onTrash,
}: {
  readonly note: { readonly id: string; readonly title: string };
  readonly pinned: boolean;
  readonly viewKind: NotesSwipeViewKind;
  readonly canDelete: boolean;
  readonly touchSelecting: boolean;
  readonly onPin?: () => void | boolean | Promise<void | boolean>;
  readonly onTrash?: () => void | boolean | Promise<void | boolean>;
}): NoteRowSwipeConfig {
  if (!canDelete || touchSelecting) {
    return { enabled: false, leftActions: [], rightActions: [] };
  }

  const rightActions: SwipeableRowAction[] = onPin
    ? [
        {
          key: pinned ? 'unpin' : 'pin',
          label: pinned ? 'Unpin' : 'Pin',
          ariaLabel: `${pinned ? 'Unpin' : 'Pin'} ${note.title}`,
          tone: pinned ? 'neutral' : 'accent',
          kind: viewKind === 'pinned' && pinned ? 'removing' : 'in-place',
          icon: createElement(pinned ? PinOff : Pin, { size: 18, strokeWidth: 1.75 }),
          testID: `notes-swipe-pin-${note.id}`,
          onPress: onPin,
        },
      ]
    : [];

  const leftActions: SwipeableRowAction[] = onTrash
    ? [
        {
          key: 'trash',
          label: 'Trash',
          ariaLabel: `Move ${note.title} to Trash`,
          tone: 'danger',
          kind: 'removing',
          icon: createElement(Trash2, { size: 18, strokeWidth: 1.75 }),
          testID: `notes-swipe-trash-${note.id}`,
          onPress: onTrash,
        },
      ]
    : [];

  return {
    enabled: leftActions.length > 0 || rightActions.length > 0,
    leftActions,
    rightActions,
  };
}
