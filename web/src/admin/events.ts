import { EventSourceParserStream, type EventSourceMessage } from 'eventsource-parser/stream';
import type { components } from '../api/schema';
import { startEventStream, type ConnectionStatus } from '../realtime/events';

export type AdminLogEntry = components['schemas']['LogEntry'];

export interface AdminEventStreamListener {
  status: (status: ConnectionStatus) => void;
  opened: (reconnected: boolean) => void;
  event: (event: EventSourceMessage) => void;
  ended: () => void;
}

class AdminStreamForbidden extends Error {}

interface AdminConnection {
  signal: AbortSignal;
  onOpen: () => void;
  onEvent: (event: EventSourceMessage) => void;
}

export async function connectAdminEvents({ signal, onOpen, onEvent }: AdminConnection): Promise<void> {
  const response = await fetch('/api/v1/admin/events', {
    headers: new Headers({ Accept: 'text/event-stream' }),
    signal,
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
  });

  if (response.status === 401 || response.status === 403) {
    throw new AdminStreamForbidden();
  }
  if (
    !response.ok
    || !response.body
    || response.headers.get('Content-Type')?.split(';', 1)[0]?.trim() !== 'text/event-stream'
  ) {
    await response.body?.cancel();
    throw new Error('Admin event stream unavailable');
  }

  onOpen();
  const reader = response.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new EventSourceParserStream({ maxBufferSize: 64 * 1024 }))
    .getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) return;
      onEvent(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * Opens the dedicated Admin-only SSE stream (/api/v1/admin/events) with
 * exponential backoff reconnection. Shared by System (logs, readings, overview)
 * and Jobs screens.
 */
export function startAdminEventStream(listener: AdminEventStreamListener): () => void {
  let forbidden = false;
  let stopInner: (() => void) | undefined;
  stopInner = startEventStream(
    async ({ signal, onOpen, onEvent }) => {
      try {
        await connectAdminEvents({ signal, onOpen, onEvent });
      } catch (error) {
        if (error instanceof AdminStreamForbidden) {
          forbidden = true;
          stopInner?.();
          listener.status('closed');
          listener.ended();
          return;
        }
        throw error;
      }
    },
    {
      status(next) {
        if (!forbidden) listener.status(next);
      },
      opened(reconnected) {
        if (!forbidden) listener.opened(reconnected);
      },
      event(event) {
        if (!forbidden) listener.event(event);
      },
      ended() {
        if (!forbidden) listener.ended();
      },
    },
  );
  return () => stopInner?.();
}
