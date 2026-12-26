import { Star, StarOff, Trash2 } from 'lucide-react';
import { createElement } from 'react';
import { APIError } from '../api/result';
import type { SwipeableRowAction } from '../components/ui/swipeable-row';
import type { DriveView, Item } from './listing';
import type { TrashImpact } from './shares';

export type DriveSwipeView = DriveView | 'search' | undefined;

export interface DriveSwipeEligibilityOptions {
  readonly readOnly?: boolean;
  readonly editingID?: string;
  readonly inTrash?: boolean;
  readonly touchSelecting?: boolean;
}

export interface DriveRowSwipeConfig {
  readonly enabled: boolean;
  readonly leftActions: readonly SwipeableRowAction[];
  readonly rightActions: readonly SwipeableRowAction[];
}

export type TrashImpactPreflightOutcome =
  | { readonly kind: 'proceed' }
  | { readonly kind: 'confirm'; readonly impact?: TrashImpact }
  | { readonly kind: 'abort'; readonly status: number; readonly message: string };

/** Reports whether a Drive row may accept touch swipe actions. */
export function isDriveItemSwipeEligible(
  item: Pick<Item, 'id' | 'kind' | 'path' | 'hidden'>,
  options: DriveSwipeEligibilityOptions,
): boolean {
  if (options.readOnly) return false;
  if (options.inTrash) return false;
  if (options.touchSelecting) return false;
  if (item.hidden) return false;
  if (item.kind === 'folder' && item.path === 'Notes') return false;
  if (options.editingID && item.id === options.editingID) return false;
  return true;
}

/**
 * Builds Drive List touch swipe actions matching ADR-0038 Section 5:
 * - Right swipe: Star / Unstar (`removing` when unstarring inside Starred, `in-place` elsewhere).
 * - Left swipe: Trash (`removing`, danger, canonical 8s Undo toast + Share Link confirmation).
 */
export function buildDriveRowSwipeActions<T extends Item>({
  item,
  view,
  readOnly = false,
  canDelete = true,
  editingID,
  inTrash = false,
  touchSelecting = false,
  onToggleStar,
  onTrash,
}: {
  readonly item: T;
  readonly view?: DriveSwipeView;
  readonly readOnly?: boolean;
  readonly canDelete?: boolean;
  readonly editingID?: string;
  readonly inTrash?: boolean;
  readonly touchSelecting?: boolean;
  readonly onToggleStar?: (item: T) => void | boolean | Promise<void | boolean>;
  readonly onTrash?: (item: T) => void | boolean | Promise<void | boolean>;
}): DriveRowSwipeConfig {
  if (!isDriveItemSwipeEligible(item, { readOnly, editingID, inTrash, touchSelecting })) {
    return { enabled: false, leftActions: [], rightActions: [] };
  }

  const rightActions: SwipeableRowAction[] = onToggleStar
    ? [
        {
          key: item.starred ? 'unstar' : 'star',
          label: item.starred ? 'Unstar' : 'Star',
          ariaLabel: `${item.starred ? 'Unstar' : 'Star'} ${item.name}`,
          tone: item.starred ? 'neutral' : 'warn',
          kind: view === 'starred' && item.starred ? 'removing' : 'in-place',
          icon: createElement(item.starred ? StarOff : Star, { size: 18, strokeWidth: 1.75 }),
          testID: `drive-swipe-star-${item.id}`,
          onPress: () => onToggleStar(item),
        },
      ]
    : [];

  const leftActions: SwipeableRowAction[] = canDelete && onTrash
    ? [
        {
          key: 'trash',
          label: 'Trash',
          ariaLabel: `Move ${item.name} to Trash`,
          tone: 'danger',
          kind: 'removing',
          icon: createElement(Trash2, { size: 18, strokeWidth: 1.75 }),
          testID: `drive-swipe-trash-${item.id}`,
          onPress: () => onTrash(item),
        },
      ]
    : [];

  return {
    enabled: leftActions.length > 0 || rightActions.length > 0,
    leftActions,
    rightActions,
  };
}

/**
 * Classifies the `POST /api/v1/drive/trash/impact` preflight check shared by
 * Drive and Notes before moving items to Trash.
 */
export async function runTrashImpactPreflight(
  fetchImpact: () => Promise<TrashImpact>,
): Promise<TrashImpactPreflightOutcome> {
  try {
    const impact = await fetchImpact();
    if (impact.active_share_count > 0) {
      return { kind: 'confirm', impact };
    }
    return { kind: 'proceed' };
  } catch (error) {
    const status = error instanceof APIError
      ? error.status
      : typeof (error as { status?: unknown })?.status === 'number'
        ? (error as { status: number }).status
        : undefined;
    if (status === 404 || status === 422) {
      const message = error instanceof Error ? error.message : 'Item cannot be moved to Trash.';
      return { kind: 'abort', status, message };
    }
    // Degrade gracefully when the preflight impact check is temporarily unavailable.
    return { kind: 'confirm', impact: undefined };
  }
}

export interface ResolvableTrashWarning {
  readonly resolve?: (trashed: boolean) => void;
}

/**
 * Pure FIFO queue helpers for Share Link trash confirmations so rapid swipes on
 * multiple shared items queue cleanly instead of cancelling each other.
 */
export function enqueueTrashWarning<T extends ResolvableTrashWarning>(
  queue: readonly T[],
  entry: T,
): readonly T[] {
  return [...queue, entry];
}

export function shiftTrashWarning<T extends ResolvableTrashWarning>(
  queue: readonly T[],
  settleHeadAsFalse: boolean,
): { readonly head: T | undefined; readonly rest: readonly T[] } {
  const [head, ...rest] = queue;
  if (settleHeadAsFalse) {
    head?.resolve?.(false);
  }
  return { head, rest };
}

export function clearTrashWarnings<T extends ResolvableTrashWarning>(
  queue: readonly T[],
): readonly T[] {
  for (const entry of queue) {
    entry.resolve?.(false);
  }
  return [];
}
