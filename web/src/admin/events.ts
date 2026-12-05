import type { components } from '../api/schema';
import {
  createEventStreamConnector,
  startEventStream,
  type EventStreamConnect,
  type EventStreamListener,
} from '../realtime/events';

export type AdminLogEntry = components['schemas']['LogEntry'];

export type AdminEventStreamListener = EventStreamListener;

export const connectAdminEvents: EventStreamConnect = createEventStreamConnector({
  url: '/api/v1/admin/events',
  unavailableMessage: 'Admin event stream unavailable',
  sendLastEventID: false,
});

/**
 * Opens the dedicated Admin-only SSE stream (/api/v1/admin/events) with
 * exponential backoff reconnection. Shared by System (readings, overview),
 * Logs, Backups, and Jobs screens.
 *
 * A terminal auth response (401/403) or `auth.expired` closes only this Admin
 * stream without ending the Workspace session.
 */
export function startAdminEventStream(
  listener: AdminEventStreamListener,
  connect: EventStreamConnect = connectAdminEvents,
): () => void {
  return startEventStream(connect, listener);
}
