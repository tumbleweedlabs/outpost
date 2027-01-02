import type {
  BuiltInMailViewOption,
  BuiltInMailViewSlug,
  DrawerBadge,
  MailBadgeMode,
  MailUnifiedViewId,
  MailViewResource,
} from './types';

/**
 * Canonical built-in Mail Views and their fixed display order.
 * Shared by Mail Settings, Email screens, `stores.mail`, and background prefetch.
 */
export const BUILT_IN_MAIL_VIEWS: readonly BuiltInMailViewOption[] = [
  { id: 'vip', name: 'VIP', description: 'Messages from your VIP senders.' },
  { id: 'invites', name: 'Invites', description: 'Calendar invitations and event updates.' },
  {
    id: 'notifications',
    name: 'Notifications',
    description: 'Automated alerts, security notices, and account updates.',
  },
  {
    id: 'newsletters',
    name: 'Newsletters',
    description: 'Mailing lists, digests, and subscriptions.',
  },
  {
    id: 'purchases',
    name: 'Purchases',
    description: 'Receipts, invoices, order confirmations, and deliveries.',
  },
] as const;

export const BUILT_IN_MAIL_VIEW_ORDER: readonly BuiltInMailViewSlug[] = BUILT_IN_MAIL_VIEWS.map(
  (v) => v.id,
);

export const UNIFIED_VIEW_ITEMS: readonly {
  readonly id: MailUnifiedViewId | 'follow_ups' | 'scheduled';
  readonly label: string;
}[] = [
  { id: 'all_inboxes', label: 'All Inboxes' },
  { id: 'flagged', label: 'Starred' },
  { id: 'snoozed', label: 'Snoozed' },
  { id: 'follow_ups', label: 'Follow-ups' },
  { id: 'scheduled', label: 'Scheduled' },
  { id: 'drafts', label: 'Drafts' },
  { id: 'sent', label: 'Sent' },
  { id: 'all_mail', label: 'All Mail' },
] as const;

/**
 * Orders Mail Views for the App Drawer and background prefetch:
 * - Built-in views in fixed order: VIP -> Invites -> Notifications -> Newsletters -> Purchases,
 *   filtering out any slug present in `hiddenViews` or marked `hidden: true`.
 * - Followed by enabled Mail Rule-backed views in `position ASC` (preserving server order
 *   when positions are omitted).
 */
export function orderMailViews(
  views: readonly (MailViewResource & { readonly position?: number })[],
  hiddenViews: readonly string[] = [],
): MailViewResource[] {
  const hiddenSet = new Set(hiddenViews.map((slug) => slug.trim().toLowerCase()));
  const builtinById = new Map<string, MailViewResource>();
  const ruleViews: (MailViewResource & { readonly position?: number; readonly idx: number })[] = [];

  views.forEach((view, idx) => {
    if (view.kind === 'builtin') {
      if (!view.hidden && !hiddenSet.has(view.id.toLowerCase())) {
        builtinById.set(view.id.toLowerCase(), view);
      }
    } else if (!view.hidden) {
      ruleViews.push({ ...view, idx });
    }
  });

  const orderedBuiltins: MailViewResource[] = [];
  for (const slug of BUILT_IN_MAIL_VIEW_ORDER) {
    const found = builtinById.get(slug);
    if (found) {
      orderedBuiltins.push(found);
    }
  }

  ruleViews.sort((a, b) => {
    const posA = typeof a.position === 'number' ? a.position : Number.MAX_SAFE_INTEGER;
    const posB = typeof b.position === 'number' ? b.position : Number.MAX_SAFE_INTEGER;
    if (posA !== posB) {
      return posA - posB;
    }
    return a.idx - b.idx;
  });

  return [...orderedBuiltins, ...ruleViews];
}

export function canOverrideMailView(
  view: Pick<MailViewResource, 'id' | 'supports_overrides'>,
): boolean {
  return Boolean(view.supports_overrides) && view.id.toLowerCase() !== 'vip';
}

export function followUpDrawerBadge(dueCount: number, badgeMode: MailBadgeMode): DrawerBadge {
  if (dueCount <= 0 || badgeMode === 'off') {
    return { kind: 'none' };
  }
  const ariaLabel = `${dueCount} due`;
  if (badgeMode === 'dot') {
    return { kind: 'dot', ariaLabel };
  }
  return {
    kind: 'count',
    text: dueCount > 99 ? '99+' : String(dueCount),
    ariaLabel,
  };
}

export function mailViewDrawerBadge(
  view: Pick<MailViewResource, 'unread_conversations' | 'unread_messages'>,
  grouping: boolean,
  badgeMode: MailBadgeMode,
): DrawerBadge {
  const unread = grouping ? view.unread_conversations : view.unread_messages;
  if (unread <= 0 || badgeMode === 'off') {
    return { kind: 'none' };
  }
  const ariaLabel = `${unread} unread`;
  if (badgeMode === 'dot') {
    return { kind: 'dot', ariaLabel };
  }
  return {
    kind: 'count',
    text: unread > 99 ? '99+' : String(unread),
    ariaLabel,
  };
}
