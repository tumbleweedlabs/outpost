import type { components } from '../api/schema';

export type MailSwipeAction = NonNullable<components['schemas']['Preferences']['mail_swipe_left']>;

export const DEFAULT_MAIL_SWIPE_LEFT: MailSwipeAction = 'archive';
export const DEFAULT_MAIL_SWIPE_RIGHT: MailSwipeAction = 'toggle_read';

export const MAIL_SWIPE_ACTION_OPTIONS: readonly {
  readonly value: MailSwipeAction;
  readonly label: string;
}[] = [
  { value: 'archive', label: 'Archive' },
  { value: 'trash', label: 'Trash' },
  { value: 'toggle_read', label: 'Mark read / unread' },
  { value: 'snooze', label: 'Snooze' },
  { value: 'pin', label: 'Pin' },
  { value: 'star', label: 'Star' },
  { value: 'move', label: 'Move' },
  { value: 'none', label: 'Off' },
] as const;

const VALID_SWIPE_ACTIONS = new Set<string>(
  MAIL_SWIPE_ACTION_OPTIONS.map((option) => option.value),
);

export function normalizeMailSwipeAction(
  value: string | null | undefined,
  fallback: MailSwipeAction,
): MailSwipeAction {
  if (typeof value === 'string' && VALID_SWIPE_ACTIONS.has(value)) {
    return value as MailSwipeAction;
  }
  return fallback;
}
