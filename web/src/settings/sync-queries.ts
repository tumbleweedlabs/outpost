import type { components } from '../api/schema';

type SyncConnection = components['schemas']['SyncConnectionResource'];

export const syncConnectionsKey = (userID: string) => ['calendar', userID, 'sync-connections'];

export function syncConnectionStatus(connection: SyncConnection) {
  if (connection.job_status === 'queued') return 'Queued';
  if (connection.job_status === 'running') return 'Syncing…';
  if (connection.state === 'reauthorization_required') return 'Reauthorize to resume sync';
  if (connection.state === 'empty_guard') return 'Empty feed · events kept';
  if (connection.state === 'error' || connection.job_status === 'failed') return 'Sync failed';
  if (connection.state === 'ready') return 'Up to date';
  return 'Waiting for first sync';
}
