import { resolveMaxSecondarySwipeActions, type SwipeActionKind, type SwipeSide } from '@outpost/swipe-math';
import {
  Archive,
  Clock,
  FolderInput,
  Inbox,
  Mail,
  MailOpen,
  Pin,
  PinOff,
  ShieldCheck,
  Star,
  StarOff,
  Trash2,
} from 'lucide-react';
import { createElement, type ReactNode } from 'react';
import type { SwipeActionTone, SwipeableRowAction } from '../components/ui/swipeable-row';
import type { ListRow } from './mail-list-rows';
import {
  DEFAULT_MAIL_SWIPE_LEFT,
  DEFAULT_MAIL_SWIPE_RIGHT,
  MAIL_SWIPE_ACTION_OPTIONS,
  normalizeMailSwipeAction,
  type MailSwipeAction,
} from './mail-swipe-options';
import { snoozeAllowed } from './snooze/snooze-api';
import { availableActions } from './triage';
import type { MailSelection } from './unified-nav';

export {
  DEFAULT_MAIL_SWIPE_LEFT,
  DEFAULT_MAIL_SWIPE_RIGHT,
  MAIL_SWIPE_ACTION_OPTIONS,
  normalizeMailSwipeAction,
  type MailSwipeAction,
};

export type MailSwipeResolvedKind =
  | 'archive'
  | 'move_to_inbox'
  | 'not_spam'
  | 'trash'
  | 'delete'
  | 'mark_read'
  | 'mark_unread'
  | 'snooze'
  | 'pin'
  | 'unpin'
  | 'flag'
  | 'unflag'
  | 'move';

export interface ResolvedMailSwipeAction {
  readonly actionKind: MailSwipeResolvedKind;
  readonly label: string;
  readonly shortLabel: string;
  readonly tone: SwipeActionTone;
  readonly requiresPicker?: 'snooze' | 'move';
  readonly requiresConfirm?: boolean;
}

function makeResolvedAction(actionKind: MailSwipeResolvedKind): ResolvedMailSwipeAction {
  switch (actionKind) {
    case 'archive':
      return { actionKind, label: 'Archive', shortLabel: 'Archive', tone: 'accent' };
    case 'move_to_inbox':
      return { actionKind, label: 'Move to Inbox', shortLabel: 'Inbox', tone: 'accent' };
    case 'not_spam':
      return { actionKind, label: 'Not spam', shortLabel: 'Not spam', tone: 'accent' };
    case 'delete':
      return {
        actionKind,
        label: 'Delete permanently',
        shortLabel: 'Delete',
        tone: 'danger',
        requiresConfirm: true,
      };
    case 'trash':
      return { actionKind, label: 'Trash', shortLabel: 'Trash', tone: 'danger' };
    case 'mark_read':
      return { actionKind, label: 'Mark read', shortLabel: 'Read', tone: 'accent' };
    case 'mark_unread':
      return { actionKind, label: 'Mark unread', shortLabel: 'Unread', tone: 'accent' };
    case 'pin':
      return { actionKind, label: 'Pin', shortLabel: 'Pin', tone: 'accent' };
    case 'unpin':
      return { actionKind, label: 'Unpin', shortLabel: 'Unpin', tone: 'neutral' };
    case 'flag':
      return { actionKind, label: 'Star', shortLabel: 'Star', tone: 'warn' };
    case 'unflag':
      return { actionKind, label: 'Unstar', shortLabel: 'Unstar', tone: 'neutral' };
    case 'snooze':
      return {
        actionKind,
        label: 'Snooze',
        shortLabel: 'Snooze',
        tone: 'accent',
        requiresPicker: 'snooze',
      };
    case 'move':
      return {
        actionKind,
        label: 'Move',
        shortLabel: 'Move',
        tone: 'neutral',
        requiresPicker: 'move',
      };
  }
}

export type MailSwipeItemState = Pick<ListRow, 'isRead' | 'isPinned' | 'isFlagged'>;

/**
 * Resolves a configured `MailSwipeAction` into a concrete contextual triage action
 * adapted for `folderRole`, matching native mobile parity:
 * - `archive` -> `move_to_inbox` in Archive, `not_spam` in Spam, `delete` in Trash,
 *   `trash` in Sent/Drafts, `archive` elsewhere.
 * - `trash` -> `delete` (Delete permanently with confirmation) in Trash, `trash` elsewhere.
 * - `snooze` -> falls back to `mark_read`/`mark_unread` where snooze is disallowed.
 */
export function resolveConfiguredMailSwipeAction(
  configured: MailSwipeAction,
  item: MailSwipeItemState,
  folderRole: string | undefined,
): ResolvedMailSwipeAction | null {
  switch (configured) {
    case 'none':
      return null;
    case 'archive':
      if (folderRole === 'archive') return makeResolvedAction('move_to_inbox');
      if (folderRole === 'spam') return makeResolvedAction('not_spam');
      if (folderRole === 'trash') return makeResolvedAction('delete');
      if (folderRole === 'sent' || folderRole === 'drafts') return makeResolvedAction('trash');
      return makeResolvedAction('archive');
    case 'trash':
      if (folderRole === 'trash') return makeResolvedAction('delete');
      return makeResolvedAction('trash');
    case 'toggle_read':
      return makeResolvedAction(item.isRead ? 'mark_unread' : 'mark_read');
    case 'snooze':
      if (!snoozeAllowed(folderRole)) {
        return makeResolvedAction(item.isRead ? 'mark_unread' : 'mark_read');
      }
      return makeResolvedAction('snooze');
    case 'pin':
      return makeResolvedAction(item.isPinned ? 'unpin' : 'pin');
    case 'star':
      return makeResolvedAction(item.isFlagged ? 'unflag' : 'flag');
    case 'move':
      return makeResolvedAction('move');
  }
}

function isActionAllowedForRole(
  candidate: MailSwipeResolvedKind,
  folderRole: string | undefined,
): boolean {
  if (candidate === 'snooze') return snoozeAllowed(folderRole);
  if (candidate === 'move') return true;
  return availableActions(folderRole).has(candidate);
}

/**
 * Builds contextual secondary reveal actions beside `primary`, deduplicated against
 * both `primary` and `oppositePrimary`, filtered to actions allowed for `folderRole`.
 */
export function resolveSecondaryMailSwipeActions(
  side: SwipeSide,
  primary: ResolvedMailSwipeAction | null,
  oppositePrimary: ResolvedMailSwipeAction | null,
  item: MailSwipeItemState,
  folderRole: string | undefined,
  maxSecondary = 2,
): readonly ResolvedMailSwipeAction[] {
  if (!primary || maxSecondary <= 0) return [];

  const used = new Set<MailSwipeResolvedKind>([primary.actionKind]);
  if (oppositePrimary) {
    used.add(oppositePrimary.actionKind);
  }

  const candidates: MailSwipeResolvedKind[] =
    side === 'left'
      ? [
          folderRole === 'trash' ? 'move_to_inbox' : 'trash',
          'snooze',
          'move',
          folderRole === 'spam' ? 'delete' : 'archive',
          item.isFlagged ? 'unflag' : 'flag',
        ]
      : [
          item.isPinned ? 'unpin' : 'pin',
          item.isFlagged ? 'unflag' : 'flag',
          item.isRead ? 'mark_unread' : 'mark_read',
          'snooze',
          'move',
        ];

  const out: ResolvedMailSwipeAction[] = [];
  for (const candidate of candidates) {
    if (out.length >= maxSecondary) break;
    if (used.has(candidate) || !isActionAllowedForRole(candidate, folderRole)) continue;
    used.add(candidate);
    out.push(makeResolvedAction(candidate));
  }
  return out;
}

/**
 * Resolves the full left and right swipe action lists for a Mail row,
 * capping secondary actions to 1 (2 total buttons) when `rowWidth < 380px`.
 */
export function buildMailSwipeTrayActions({
  swipeLeft,
  swipeRight,
  item,
  folderRole,
  rowWidth,
}: {
  swipeLeft: MailSwipeAction;
  swipeRight: MailSwipeAction;
  item: MailSwipeItemState;
  folderRole: string | undefined;
  rowWidth: number;
}): {
  readonly left: readonly ResolvedMailSwipeAction[];
  readonly right: readonly ResolvedMailSwipeAction[];
} {
  const maxSecondary = resolveMaxSecondarySwipeActions(rowWidth, 2);
  const leftPrimary = resolveConfiguredMailSwipeAction(swipeLeft, item, folderRole);
  const rightPrimary = resolveConfiguredMailSwipeAction(swipeRight, item, folderRole);

  const leftSecondaries = resolveSecondaryMailSwipeActions(
    'left',
    leftPrimary,
    rightPrimary,
    item,
    folderRole,
    maxSecondary,
  );
  const rightSecondaries = resolveSecondaryMailSwipeActions(
    'right',
    rightPrimary,
    leftPrimary,
    item,
    folderRole,
    maxSecondary,
  );

  return {
    left: leftPrimary ? [leftPrimary, ...leftSecondaries] : [],
    right: rightPrimary ? [rightPrimary, ...rightSecondaries] : [],
  };
}

/**
 * Returns `'removing'` strictly when executing `actionKind` removes the row from the
 * currently displayed view (so `SwipeableRow` only slides rows off-screen when they
 * actually leave the list). Interactive pickers (`snooze`, `move`) and confirmation
 * dialogs (`delete`, missing Archive folder) always stay `'in-place'`.
 */
export function resolveMailSwipeActionKind({
  actionKind,
  selection,
  folderRole,
  searchActive = false,
  searchScope = 'all',
  needsCreateArchive = false,
}: {
  actionKind: MailSwipeResolvedKind;
  selection?: MailSelection | null;
  folderRole: string | undefined;
  searchActive?: boolean;
  searchScope?: 'list' | 'all mail' | 'all';
  needsCreateArchive?: boolean;
}): SwipeActionKind {
  if (actionKind === 'snooze' || actionKind === 'move' || actionKind === 'delete') {
    return 'in-place';
  }
  if (actionKind === 'archive' && needsCreateArchive) {
    return 'in-place';
  }
  if (actionKind === 'trash') {
    return 'removing';
  }
  if (searchActive && searchScope !== 'list') {
    return 'in-place';
  }

  if (selection) {
    switch (selection.kind) {
      case 'unified':
        switch (selection.id) {
          case 'all_inboxes':
            return actionKind === 'archive' ? 'removing' : 'in-place';
          case 'all_mail':
            return 'in-place';
          case 'flagged':
            return actionKind === 'unflag' ? 'removing' : 'in-place';
          case 'snoozed':
            return actionKind === 'archive' || actionKind === 'move_to_inbox'
              ? 'removing'
              : 'in-place';
          case 'sent':
          case 'drafts':
            return 'in-place';
        }
        break;
      case 'mail_view':
        return 'in-place';
      case 'folder':
        if (folderRole === 'trash') {
          return actionKind === 'move_to_inbox' ? 'removing' : 'in-place';
        }
        if (folderRole === 'spam') {
          return actionKind === 'not_spam' || actionKind === 'move_to_inbox'
            ? 'removing'
            : 'in-place';
        }
        if (folderRole === 'archive') {
          return actionKind === 'move_to_inbox' ? 'removing' : 'in-place';
        }
        if (folderRole === 'sent' || folderRole === 'drafts') {
          return 'in-place';
        }
        if (folderRole === 'snoozed') {
          return actionKind === 'archive' || actionKind === 'move_to_inbox'
            ? 'removing'
            : 'in-place';
        }
        // Inbox and custom folders
        return actionKind === 'archive' ? 'removing' : 'in-place';
      default:
        return 'in-place';
    }
  }

  if (folderRole === 'trash' || folderRole === 'archive') {
    return actionKind === 'move_to_inbox' ? 'removing' : 'in-place';
  }
  if (folderRole === 'spam') {
    return actionKind === 'not_spam' || actionKind === 'move_to_inbox' ? 'removing' : 'in-place';
  }
  if (folderRole === 'sent' || folderRole === 'drafts') {
    return 'in-place';
  }
  if (folderRole === 'snoozed') {
    return actionKind === 'archive' || actionKind === 'move_to_inbox' ? 'removing' : 'in-place';
  }
  return actionKind === 'archive' ? 'removing' : 'in-place';
}

export function mailSwipeActionIcon(actionKind: MailSwipeResolvedKind): ReactNode {
  const props = { size: 16, strokeWidth: 1.85, 'aria-hidden': true as const };
  switch (actionKind) {
    case 'archive':
      return createElement(Archive, props);
    case 'move_to_inbox':
      return createElement(Inbox, props);
    case 'not_spam':
      return createElement(ShieldCheck, props);
    case 'trash':
    case 'delete':
      return createElement(Trash2, props);
    case 'mark_read':
      return createElement(MailOpen, props);
    case 'mark_unread':
      return createElement(Mail, props);
    case 'pin':
      return createElement(Pin, props);
    case 'unpin':
      return createElement(PinOff, props);
    case 'flag':
      return createElement(Star, props);
    case 'unflag':
      return createElement(StarOff, props);
    case 'snooze':
      return createElement(Clock, props);
    case 'move':
      return createElement(FolderInput, props);
  }
}

export function formatMailSwipeAriaLabel(
  action: ResolvedMailSwipeAction,
  subject: string,
): string {
  const title = subject.trim() || '(No subject)';
  switch (action.actionKind) {
    case 'trash':
      return `Move ${title} to Trash`;
    case 'delete':
      return `Delete ${title} permanently`;
    case 'move_to_inbox':
      return `Move ${title} to Inbox`;
    case 'move':
      return `Move ${title} to folder`;
    default:
      return `${action.label} ${title}`;
  }
}

export function toSwipeableRowActions({
  resolved,
  row,
  selection,
  folderRole,
  searchActive,
  searchScope,
  needsCreateArchive,
  onExecute,
}: {
  resolved: readonly ResolvedMailSwipeAction[];
  row: Pick<ListRow, 'id' | 'subject'>;
  selection: MailSelection;
  folderRole: string | undefined;
  searchActive?: boolean;
  searchScope?: 'list' | 'all mail' | 'all';
  needsCreateArchive?: boolean;
  onExecute: (actionKind: MailSwipeResolvedKind) => void;
}): readonly SwipeableRowAction[] {
  return resolved.map((action) => ({
    key: action.actionKind,
    label: action.label,
    shortLabel: action.shortLabel,
    tone: action.tone,
    kind: resolveMailSwipeActionKind({
      actionKind: action.actionKind,
      selection,
      folderRole,
      searchActive,
      searchScope,
      needsCreateArchive,
    }),
    icon: mailSwipeActionIcon(action.actionKind),
    ariaLabel: formatMailSwipeAriaLabel(action, row.subject),
    testID: `mail-swipe-action-${action.actionKind}`,
    onPress: () => onExecute(action.actionKind),
  }));
}
