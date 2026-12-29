import type { components } from '../api/schema';

type Connection = components['schemas']['SyncConnectionResource'];

function isSyncing(connection: Connection) {
  return connection.job_status === 'queued' || connection.job_status === 'running';
}

function hasFailingFollowedCollection(connection: Connection) {
  return Boolean(
    connection.collections?.some(
      (collection) =>
        collection.followed && (collection.state === 'error' || collection.state === 'empty_guard'),
    ),
  );
}

/**
 * Whether a Sync Connection needs the User's attention and should show a
 * warning icon on its Calendar sidebar heading.
 */
export function syncConnectionNeedsAttention(connection: Connection): boolean {
  if (connection.state === 'reauthorization_required') return true;
  if ((connection.conflicts ?? 0) > 0) return true;
  if (isSyncing(connection)) return false;
  return (
    connection.state === 'error' ||
    connection.state === 'empty_guard' ||
    connection.job_status === 'failed' ||
    hasFailingFollowedCollection(connection)
  );
}

/** Short reason shown in the sidebar warning icon tooltip. */
export function syncAttentionReason(connection: Connection): string {
  if (connection.state === 'reauthorization_required') return 'Reauthorize to resume sync';
  if (connection.state === 'empty_guard') return 'Empty feed · events kept';
  if (connection.state === 'error' || connection.job_status === 'failed') return 'Sync failed';
  const conflicts = connection.conflicts ?? 0;
  if (conflicts > 0) return `${conflicts} ${conflicts === 1 ? 'conflict' : 'conflicts'} to review`;
  if (
    connection.collections?.some(
      (collection) => collection.followed && collection.state === 'empty_guard',
    )
  ) {
    return 'Reported empty · events kept';
  }
  return 'Sync needs attention';
}

export interface SubscriptionsAttentionTarget {
  label: string;
  tooltip: string;
  connectionID?: string;
}

/**
 * Warning icon target for the Subscriptions heading: navigates straight to the
 * failing subscription's page when one needs attention, or to the overview when
 * several do.
 */
export function subscriptionsAttentionTarget(
  subscriptions: readonly Connection[],
): SubscriptionsAttentionTarget | null {
  const failing = subscriptions.filter(syncConnectionNeedsAttention);
  if (failing.length === 0) return null;
  if (failing.length === 1) {
    const only = failing[0]!;
    return {
      connectionID: only.id,
      label: `Sync needs attention for ${only.name}`,
      tooltip: syncAttentionReason(only),
    };
  }
  return {
    label: 'Sync needs attention for Subscriptions',
    tooltip: `${failing.length} subscriptions need attention`,
  };
}
